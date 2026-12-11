/**
 * `@weq/service` — front-end facing services, split into two layers:
 *
 *   bootstrap/  — usable before any account is selected.
 *                 Take a `Platform` in their constructor.
 *                 (Detect / Key / UserConfig)
 *
 *   account/    — usable after `openAccount()` returned a session.
 *                 Take an `AccountSession` in their constructor.
 *                 (TestMsg, future Profile / Statistics / Report …)
 *
 *   common/     — account-independent helpers that aren't bootstrap services
 *                 (e.g. voice-transcription model management). Zero-native.
 *
 * Lifecycle: bootstrap services are singletons living for the whole app.
 * Account services are short-lived — recreate on account switch alongside
 * the session.
 */

// ---- bootstrap ----
export { AnalysisReportsService } from './account/analysis_reports';
export type {
  ForwardCardTarget,
  ForwardExportTarget,
  ForwardRecordTarget,
  MessageCategory,
  ConversationRecordType,
} from './account/message_filter';
export { CONVERSATION_RECORD_TYPES, MESSAGE_CATEGORIES } from './account/message_filter';
export { installContentSearchCapture } from './account/content_search_capture';
export { writeCompositionBundle } from './account/export/composition_export';
export { fileDigest } from './account/export/archive_resource';
export type {
  SavedAnalysisRequest,
  SavedAnalysisReport,
  AnalysisReportSummary,
} from './account/analysis_reports';
export { Win32DetectService } from './bootstrap/win32_detect';
export type { QqInstallInfo } from './bootstrap/win32_detect';

export { KeyService } from './bootstrap/key';
export { loginDbPaths, readLoginAccounts } from './bootstrap/login_db';
export type {
  KeyResult,
  KeyEvent,
  QuickLoginStreamOptions,
  QrLoginStreamOptions,
} from './bootstrap/key';

export { createDirectAttachHook, createCachedAttachHook } from './bootstrap/attach';
export type {
  AttachHook,
  AttachIdentity,
  AttachHintChoice,
  AttachHintAnswer,
} from './bootstrap/attach';
export { runUnprivilegedAttach } from './bootstrap/attach_flow';
export type { DirectAttachFailure, AttachFlowDeps } from './bootstrap/attach_flow';
export {
  CredentialRepairRequiredError,
  DebugReadUnavailableError,
} from './common/credential_repair';
export type { OnlineCredentialIssue } from './common/credential_repair';

export {
  UserConfigService,
  DEFAULT_APP_SETTINGS,
  COMPOSER_FONT_SIZES,
  MAX_LOG_RETENTION_DAYS,
} from './bootstrap/user_config';
export type {
  UserConfig,
  AutoEnterTarget,
  AppSettings,
  AppSettingsPatch,
  ComposerFontChoice,
  ComposerFontSize,
  ComposerFontSettings,
  TypingStatusSettings,
  TypingStatusMode,
  TypingStatusConversation,
  AppLockConfig,
  AppLockMethod,
  WindowCloseBehavior,
  VoiceTranscribeConfig,
  RecognitionPriority,
  AutoOcrMode,
  AutoOcrTarget,
  OcrModelsConfig,
  LocalModelResources,
  McpServerConfig,
  OneBotConfig,
  OneBotWebSocketServerConfig,
  OneBotWebSocketClientConfig,
  OneBotHttpServerConfig,
  OneBotHttpClientConfig,
  WeqAssistantConfig,
  AgentLabSettings,
  LinkPreviewConfig,
  ExternalChatpicConfig,
  ExternalRkeyConfig,
  ExternalRkeyServerConfig,
  SsePushConfig,
  SsePushServerConfig,
  ExportPresets,
  ExportPresetVariant,
  ExportLightboxPreset,
  ExportScheduledPreset,
  ExportPresetOptions,
  CallRecordingConfig,
  CallRecordingMode,
} from './bootstrap/user_config';
export { AgentLabConfigService } from './bootstrap/agentlab_config';

export { MediaCacheService } from './bootstrap/media_cache';
export type {
  AvatarCacheService,
  AvatarBlob,
  MediaBlob,
  CacheSubdir,
} from './bootstrap/media_cache';

export { LinkPreviewService } from './bootstrap/link_preview';
export type {
  LinkPreview,
  ScreenshotHook,
  LinkScreenshotRequest,
  LinkScreenshotResource,
} from './bootstrap/link_preview';

export { GlobalConfigService } from './bootstrap/global_config';
export type {
  GlobalInstallInfo,
  OnlineProbe,
  DbFileStat,
  DirSize,
  DirSizeProgress,
} from './bootstrap/global_config';

export {
  warmupSigner,
  primeSignerHints,
  describeSignerCache,
  getSignerHints,
  rememberSignerHints,
  readSignerCache,
} from './bootstrap/signer_cache';
export type {
  SignerCacheEntry,
  SignerCacheStatus,
  SignerWarmupResult,
  SignerNative,
} from './bootstrap/signer_cache';

// ---- account ----
export {
  AccountConfigService,
  accountConfigId,
  rkeyExpiryMs,
  clientKeyExpiryMs,
} from './account/user_config';
export {
  chatpicFileName,
  chatpicRelPaths,
  resolveChatpicFile,
  validateChatpicRoot,
  CHATPIC_FOLDERS,
  type ChatpicFolder,
} from './account/chatpic';
export type {
  AccountConfig,
  AccountConfigMetadata,
  AccountNoticeRead,
  AccountTuringState,
  DownloadRkey,
  ClientKey,
} from './account/user_config';
export { fetchHomeDress, toPeerDress, toPeerDressFromUsing } from './account/home_dress';
export { ensureCallBackground } from './account/call_background';
export type { CallBackground } from './account/call_background';
export {
  CallSession,
  protocolSignaling,
  realTimers,
} from './account/call_session';
export type {
  CallState,
  CallEndReason,
  CallSnapshot,
  CallTarget,
  CallSessionOptions,
  CallSignaling,
  CallAudioCodec,
  CallListener,
  CallAudioListener,
  CallVideoListener,
  CallVideoEncoder,
  CallVideoEncoding,
  VideoFramePayload,
  VideoStreamInfo,
  UdpTransport,
  CallTimers,
} from './account/call_session';
export {
  GroupCallSession,
  makeGroupStream,
  realGroupTimers,
} from './account/group_call_session';
export type {
  GroupCallState,
  GroupCallEndReason,
  GroupCallMember,
  GroupCallChatMessage,
  GroupCallSnapshot,
  GroupCallSessionOptions,
  GroupCallSignaling,
  GroupCallTransport,
  GroupCallCodec,
  GroupCallTimers,
  GroupCallListener,
  GroupCallAudioListener,
  GroupCallVideoListener,
} from './account/group_call_session';
export { warmJiebaDict, segmentWords } from './account/text_segment';
export type { HomeDressSnapshot, PeerDressExtra, PeerDressSnapshot } from './account/home_dress';
export {
  vipInfoFromPrivileges,
  resolveVipBadge,
  fetchAccountVipInfo,
  VIP_PSKEY_DOMAIN,
} from './account/vip';
export type { VipInfo, VipTier, FetchAccountVipOptions } from './account/vip';
export {
  fetchClientKey,
  fetchDownloadRkeys,
  requestDecryptKeyFromInstance,
} from './account/online_ticket';
export type { OnlineTicketNt } from './account/online_ticket';
export {
  fetchOtherDeviceDatabaseKey,
  createOtherDeviceKeyContext,
} from './account/other_device_key';
export type { OtherDeviceInstance, OtherDeviceKeyContext } from './account/other_device_key';
export type {
  BubbleFrameInsets,
  BubbleSkin,
  BubbleSlice,
  MessageBubbleSkin,
} from './account/bubble_skin';
export { DressService, createDressService } from './account/dress_service';
export { DressConfigService } from './account/dress_config';
export {
  DressConversationStore,
  type DressConversation,
  type DressConversationEntry,
  type DressConversationSlot,
} from './account/dress_conversations';
export {
  DRESS_DERIVE_VERSION,
  DressSharedCache,
  fontFamilyFor,
} from './account/dress_shared_cache';
export { migrateDressData } from './account/dress_migrate';
export {
  configureDressIndexResources,
  getDressIndexStore,
  subscribeDressIndexResources,
  parseDressIndexManifest,
  DRESS_INDEX_KINDS,
} from './account/dress_index';
export type {
  DressIndexKind,
  DressIndexManifest,
  DressIndexState,
} from './account/dress_index';
export type {
  DressManifest,
  InstalledFont,
} from './account/dress_service';
export type {
  DressScope,
  DressScopeKind,
  DressScopes,
  DressBackgroundSource,
} from './account/dress_config';
export type {
  BubbleSidecar,
  FontDerived,
  FontFx,
  FontFxVariant,
  FontSidecar,
  PendantSidecar,
} from './account/dress_shared_cache';
export { MsgDecorationCacheService } from './account/msg_decoration';
export type { ResolvedMsgDecoration, ResolvedWidget } from './account/msg_decoration';
export {
  getDressRank,
  searchDress,
  normalizeMallItems,
  DressAppId,
} from './account/web/dress_mall';
export type { DressMallItem } from './account/web/dress_mall';
export { AccountMonitorService } from './account/monitor';
export {
  canReuseSessionMaterial,
  isCompleteSessionMaterial,
} from './common/session_material';
export {
  attachAndRegisterSsoSession,
  registerSsoSession,
  registerSsoSessionFromStored,
  ssoSigningMaterial,
  resolveDeviceGuid,
  resolveSsoClientSnapshot,
  resolveSubAppId,
  PC_SUB_APP_ID,
} from './account/sso_session';
export type { SsoIdentity, StoredSsoMaterial } from './account/sso_session';
export {
  MediaDownloadService,
  PRIVATE_IMAGE_RKEY_TYPE,
  GROUP_IMAGE_RKEY_TYPE,
  PRIVATE_VIDEO_RKEY_TYPE,
  GROUP_VIDEO_RKEY_TYPE,
  PRIVATE_PTT_RKEY_TYPE,
  GROUP_PTT_RKEY_TYPE,
} from './account/media_download';
export type { DownloadOptions, ExternalRkeySource } from './account/media_download';
export { ExternalRkeyService } from './account/external_rkey';
export { normalizeNapcatBaseUrl, fetchNapcatRkeys } from './account/rkey_server';
export type { NapcatRkeyServerResult } from './account/rkey_server';
export { RecentContactService } from './account/recent_contact';
export { GuildDirectService, guildAvatarUrlFromMeta } from './account/guild_direct';
export type { GuildDirectSessionView, RenderGuildDirectMsg } from './account/guild_direct';
export { HiddenSessionService } from './account/hidden_session';
export type { HiddenSessionSummary } from './account/hidden_session';
export { DraftService, chatTypeOf } from './account/draft';
export type { SaveDraftInput, DraftPeerKind } from './account/draft';
export { DeletedSessionService } from './account/deleted_session';
export type { DeletedSessionSummary } from './account/deleted_session';
export { OfficialAccountService } from './account/official_account';
export type { OfficialAccountSummary } from './account/official_account';
export { ServiceAccountService } from './account/service_account';
export type { ServiceAccountSummary } from './account/service_account';
export { AiAssistantService, aiMessagePlainText } from './account/ai_assistant';
export type {
  AiAssistantSessionSummary,
  AiAssistantMessage,
  AiAssistantConversation,
} from './account/ai_assistant';
export { ForwardMsgService, forwardCacheIdentity } from './account/forward';
export { MsgService } from './account/msg';
export type { MsgSalvageSource } from './account/msg';
export * from './account/annual_report';
export {
  GroupInfoService,
  type RelationGraphData,
  type RelationGraphSummary,
  type RelationGraphNode,
  type RelationGraphGroup,
  type SelfGroupLevel,
  type GroupStatsReport,
  type GroupMessageRankingItem,
  type GroupWordCloudItem,
  type GroupDailyActivityItem,
  type GroupStatsTimeline,
  type GroupStatsRange,
  type GroupJoinBatchMember,
  type GroupJoinBatch,
  type GroupJoinBatchReport,
  type ConversationGraphNodeView,
  type GroupConversationGraphReport,
  type GroupTodoView,
} from './account/group_info';
export {
  BuddyAnalyticsService,
  type BuddyAnalytics,
  type BuddyReplyStats,
  type BuddyAnalyticsRange,
  type BuddyAnalyticsTimeline,
} from './account/buddy_analytics';
export { GroupNotifyService } from './account/group_notify';
export type { GroupNotifyOnlineDeps } from './account/group_notify';
export { ProfileService } from './account/profile';
export type { ProfileOnlineDeps } from './account/profile';
export {
  EmojiService,
  feeTypeLabel as marketFeeTypeLabel,
  type SystemFaceEntry,
  type MarketPackDetail,
  type MarketPackItem,
  type MarketPackKey,
  type MarketPackFeeType,
  type PanelFaceItem,
  type PanelFaceGroup,
  type PanelRecentItem,
  type PanelFavItem,
  type PanelRelatedTag,
  type PanelRelatedGif,
} from './account/emoji';
export type { EmojiOnlineDeps } from './account/emoji';
export { favoriteEmojiFileRevision } from './account/favorite_emoji_cache';
export {
  createFavoriteEmojiBundle,
  readFavoriteEmojiBundle,
  planFavoriteEmojiImport,
  FAVORITE_EMOJI_BUNDLE_FORMAT,
  FAVORITE_EMOJI_BUNDLE_VERSION,
  FAVORITE_EMOJI_MAX_ITEMS,
  FAVORITE_EMOJI_MAX_IMAGE_BYTES,
  FAVORITE_EMOJI_MAX_DATA_BYTES,
  FAVORITE_EMOJI_MAX_MANIFEST_BYTES,
  FAVORITE_EMOJI_MAX_ARCHIVE_BYTES,
  FAVORITE_EMOJI_MANIFEST,
} from './account/favorite_emoji_bundle';
export type {
  FavoriteEmojiExportSource,
  FavoriteEmojiImage,
  FavoriteEmojiBundleItem,
  FavoriteEmojiImportDisposition,
  FavoriteEmojiImportPlanItem,
} from './account/favorite_emoji_bundle';
export { runFavoriteEmojiImport } from './account/favorite_emoji_import';
export {
  FavoriteEmojiImportSession,
  FAVORITE_EMOJI_PREVIEW_TTL_MS,
} from './account/favorite_emoji_import_session';
export type { FavoriteEmojiImportPreview } from './account/favorite_emoji_import_session';
export { exportOnlineFavoriteEmojiBundle } from './account/favorite_emoji_export';
export type { FavoriteEmojiExportPort } from './account/favorite_emoji_export';
export type {
  FavoriteEmojiImportPort,
  FavoriteEmojiImportState,
  FavoriteEmojiImportResultItem,
  FavoriteEmojiImportResult,
} from './account/favorite_emoji_import';
export type { MarketEmoticonPackage } from '@weq/db';
export { FileAssistantService } from './account/file_assistant';
export { CollectionService, type CollectionPage } from './account/collection';
export {
  CollectionHistoryStore,
  type CollectionHistorySummary,
} from './account/collection_history';
export {
  RedBagService,
  type RedBagDetailQuery,
  type RedBagDetailView,
  type RedBagGrabView,
  type RedBagNative,
  type RedBagSendParams,
  type RedBagSendView,
} from './account/redbag';
export { FileSearchService } from './account/file_search';
export type { FileType, SearchResult } from './account/file_search';
export { OnlineStatusService } from './account/online_status';
export type { OnlineStatusOnlineDeps } from './account/online_status';
export type { FormattedOnlineStatus } from './account/online_status';
export { AgentLabService, type CloneConversationEvent } from './account/agentlab';
export type {
  AgentLabMediaDeps,
  EndpointResolver,
  AgentLabBuildProgress,
} from './account/agentlab';
export { TokenUsageStore } from './account/agentlab_usage';
export type { TokenStats, TokenUsageRecord } from './account/agentlab_usage';
export type { AgentLabSession } from './account/agentlab_session';
export { ConversationStore } from './account/agentlab_conversation';
export type { ConversationTurn } from './account/agentlab_conversation';
export {
  WeqAssistantService,
  buildArkJson,
  rewriteArkPort,
  generateWeqAssistantUid,
  WEQ_ASSISTANT_UIN,
  WEQ_ASSISTANT_NICK,
} from './account/weq_assistant';
export type { WeqTweetCard } from './account/weq_assistant';
export { AssistantService, ASSISTANT_AGENT_ID, mergeAssistantConfig } from './account/assistant';
export { withAssistantToolDeadline } from './account/assistant_tool_deadline';
export type { AssistantSendMode } from './account/assistant_config';
export type {
  AssistantConfig,
  AssistantReasoningEffort,
  AssistantSession,
  AssistantSessionGeneration,
  AssistantTools,
  AssistantToolSpec,
  AssistantStep,
  AssistantProcessStep,
  AssistantTaskEvent,
  AssistantArtifact,
  AssistantPlanStep,
  AssistantInvestigationPlan,
  AssistantWorkspace,
} from './account/assistant';
export type { RenderC2cMsg, RenderGroupMsg, MessagePageOptions, RecallInfo } from './account/msg';
export { DeletedMsgStore } from './account/deleted_msgs';
export type { DeletedMsgRecord } from './account/deleted_msgs';
export { AntiRecallService, DEFAULT_ANTI_RECALL_CONFIG } from './account/anti_recall';
export type {
  AntiRecallConfig,
  AntiRecallMethod,
  AntiRecallStatus,
  AntiRecallOptions,
  RecallNotifyEvent,
} from './account/anti_recall';
export { notifyKey } from './account/anti_recall';
export {
  IntentSenseService,
  INTENT_LABELS,
  EMOTION_LABELS,
  DEFAULT_INTENT_SENSE_CONFIG,
  normalizeIntentSenseConfig,
} from './account/intent_sense';
export type {
  IntentKind,
  EmotionKind,
  IntentConversationKind,
  IntentSenseResult,
  IntentSenseConfig,
  IntentSenseStatus,
  IntentSenseOptions,
  IntentLocalAnalyzeOptions,
  IntentLocalEnginePort,
  IntentAnalyzedEvent,
  IntentAnalysisProgress,
  ReplySuggestionHistoryEntry,
  ReplySuggestionTimings,
  ReplySuggestionContextSummary,
  SuggestionUnsentMessage,
  ReplySuggestionDetails,
  ReplySuggestionTrace,
  IntentProfile,
  MbtiDim,
  ProfileHints,
  ReplySuggestion,
  EnsureStats,
} from './account/intent_sense';
export {
  analyzePragmatics,
  calibrateIntentSense,
  detectUpstreamSignal,
  type IntentContextTurn,
  type UpstreamContextSignal,
  type PragmaticAnalysis,
  type RawEngineSenseOutput,
} from './account/intent_corpus';
export { MergeForwardDraftStore } from './account/merge_forward_drafts';
export { MergeForwardArchiveStore } from './account/merge_forward_archive';
export type {
  MergeForwardArchiveEntry,
  MergeForwardArchiveKind,
} from './account/merge_forward_archive';
export type {
  MergeForwardDraft,
  MergeForwardDraftInput,
  MergeForwardNode,
  MergeForwardSender,
} from './account/merge_forward_drafts';
export { toObservedRenderElements, toRenderElements } from './account/msg_view';
export type { RenderElement, RenderTextElement } from './account/msg_view';
// 渲染层要按这个类型读 RenderTextElement.urlVerify，从 codec 借道转出去。
export type { UrlVerifyInfo } from '@weq/codec';
export { MsgSearchService } from './account/msg_search';
export { UnifiedSearchService, SEARCH_CATEGORIES } from './account/unified_search';
export type { UnifiedSearchServiceOptions } from './account/unified_search';
export type { CollectionSearchHit } from './account/collection_search';
export type { GeneratedSearchHit, GeneratedSearchSources } from './account/generated_search';
export {
  ContentSearchStore,
  CONTENT_SEARCH_CATEGORIES,
  contentSearchKey,
} from './account/content_search';
export { htmlPlainText } from './common/html_text';
export { qzoneFeedSearchRecord } from './account/content_search_projection';
export type {
  ContentSearchHit,
  ContentSearchTarget,
  ContentSearchCategory,
  ContentSearchRecord,
  ContentSearchPage,
  ContentSearchCoverage,
} from './account/content_search';
export { listGeneratedConversations, captureGeneratedContent } from './account/generated_content';
export { resolveGeneratedResource } from './account/export/generated_resources';
export type {
  GeneratedContentTarget,
  GeneratedContentSnapshot,
  GeneratedConversation,
} from './account/generated_content';
export { GENERATED_EXPORT_FORMATS } from './account/export/generated_export';
export type {
  SearchCategory,
  ContactSearchHit,
  GroupSearchHit,
  FtsSource,
  ConversationSearchHit,
  FriendSearchHit,
  GroupMemberSearchHit,
  ChatRecordSearchHit,
  FileSearchHit,
  ConversationRecordHit,
  SearchHistoryHit,
  QuickSearchResult,
  SlowSearchResult,
  MoreSearchResult,
} from './account/unified_search';
export { UnreadInfoService } from './account/unread_info';
export { createQqUnreadCountSource } from './account/unread_count_source';
export type { UnreadCountSource } from './account/unread_count_source';
export { waitForUnreadWrites } from './account/local_unread';
export { DbDecryptService, isLoginDb, LOGIN_DB_KEY } from './account/db_decrypt';
export { LoginAccountToolService, resolveLoginAccountDir } from './account/login_account_tool';
export type {
  LoginAccountEntry,
  LoginAccountSyncHooks,
  LoginAccountToolDeps,
  LoginAccountWriteResult,
} from './account/login_account_tool';
export type {
  AccountDbFile,
  DbDecryptItem,
  DbDecryptMode,
  DbDecryptOptions,
  DbDecryptResult,
} from './account/db_decrypt';
export { DbExplorerService } from './account/db_explorer';
export type {
  DbCell,
  DbInputValue,
  RowKey,
  DbObject,
  DbColumn,
  TableRowsResult,
  QueryResult,
} from './account/db_explorer';
export {
  AvatarResourceService,
  AVATAR_SCOPES,
  AVATAR_VARIANT_STALE_MS,
  avatarHashForUid,
} from './account/avatar_resource';
export type {
  AvatarLocalFile,
  AvatarScope,
  AvatarVariant,
  AvatarScopeInfo,
  AvatarEntry,
  AvatarPage,
  AvatarPathProbe,
} from './account/avatar_resource';
export { SysEmojiResourceService } from './account/sys_emoji_resource';
export type {
  SysEmojiFormat,
  SysEmojiEntry,
  SysEmojiPage,
} from './account/sys_emoji_resource';
export { SysEmojiDownloadService } from './account/sys_emoji_download';
export type {
  SysEmojiSource,
  SysEmojiDownloadResult,
  SysEmojiDownloadStatus,
  SysEmojiFetchOutcome,
} from './account/sys_emoji_download';
export { MarketEmojiResourceService } from './account/market_emoji_resource';
export type {
  MarketFaceEntry,
  MarketFacePage,
} from './account/market_emoji_resource';
export {
  CustomEmojiResourceService,
  CUSTOM_EMOJI_SCOPES,
} from './account/custom_emoji_resource';
export type {
  CustomEmojiScope,
  CustomEmojiVariant,
  CustomEmojiScopeInfo,
  CustomEmojiEntry,
  CustomEmojiPage,
} from './account/custom_emoji_resource';
export { RelatedEmojiResourceService } from './account/related_emoji_resource';
export type {
  RelatedEmojiKeyword,
  RelatedEmojiPage,
} from './account/related_emoji_resource';
export { MemeSuggestService } from './account/meme_suggest';
export type { MemeSuggestResult } from './account/meme_suggest';
export { FileResourceService, FILE_CATEGORIES, classifyFile } from './account/file_resource';
export type {
  FileCategory,
  FileSortKey,
  FileSortOrder,
  FileResourceEntry,
  FileDirSummary,
  FileDirPage,
  DownloadFileEntry,
  DownloadFilePage,
  FileListOptions,
} from './account/file_resource';
export { ComposeImageService, COMPOSE_IMAGE_EXTENSIONS } from './account/compose_image';
export type { StagedComposeImage } from './account/compose_image';
export { MediaResourceService } from './account/media_resource';
export type {
  MediaResourceKind,
  FlatMediaEntry,
  MonthMediaEntry,
  FlatMediaPage,
  MonthMediaPage,
  VoiceMediaEntry,
  VoiceMediaPage,
  ResourceTreeKey,
  ResourceBucket,
  ResourceStat,
} from './account/media_resource';
export { ResourceCleanupService } from './account/resource_cleanup';
export type {
  CleanupVariant,
  CleanupTier,
  CleanupBucket,
  CleanupTargetStat,
  CleanupInstruction,
  CleanupTargetResult,
  CleanupResult,
} from './account/resource_cleanup';
export {
  AFFECTED_SAMPLE_PAGES,
  mapBadPagesToObjects,
  scanDatabaseBadPages,
} from './account/bad_pages';
export type { AffectedObject, BadPageScanReport, ScanBadPagesInput } from './account/bad_pages';
export {
  ACCOUNT_HEALTH_DATABASES,
  DB_HEALTH_REPORT_PREFIX,
  checkAccountDatabaseFile,
  checkAccountDatabaseHealth,
  collectDbDamageFeedback,
  findLatestDbHealthReport,
  formatDbHealthFailures,
  renderDbHealthReportMarkdown,
  writeDbHealthReport,
} from './account/db_health';
export type {
  DbHealthFailure,
  DbHealthReportInput,
  DbDamageFeedbackInput,
  DbDamageFeedbackResult,
  DbDamageFeedbackTarget,
} from './account/db_health';
export { DbToleranceService } from './account/db_tolerance';
export type { DbToleranceConfig } from './account/db_tolerance';
export {
  DB_REPAIR_CACHE_DIR,
  DEFAULT_BACKUP_KEEP,
  DbRepairError,
  DbRepairHistory,
  DbRepairService,
  classifyLock,
  concludeCheckup,
  dbRepairPaths,
  dbRepairRoot,
  isQqProcessName,
  isSelfProcessName,
  makeStamp,
  probeDbLayout,
  productTempPath,
  renderDbRepairReportMarkdown,
  resolveAccountDbDir,
} from './account/db_repair';
export type {
  DbRepairAccountInfo,
  DbRepairAccountRef,
  DbRepairBackupResult,
  DbRepairCheckup,
  DbRepairCheckupIntegrity,
  DbRepairCheckupPages,
  DbRepairCheckupVerdict,
  DbRepairDeps,
  DbRepairErrorCode,
  DbRepairLockClassification,
  DbRepairLockHolder,
  DbRepairLockProbe,
  DbRepairLayoutProbe,
  DbRepairPaths,
  DbRepairPhase,
  DbRepairPreflight,
  DbRepairProgress,
  DbRepairReadiness,
  DbRepairRecord,
  DbRepairRecordKind,
  DbRepairRecordState,
  DbRepairRecoverOptions,
  DbRepairRecoverPhaseTiming,
  DbRepairRecoverReport,
  DbRepairRecoverVerification,
  DbRepairReportOptions,
  DbRepairRequest,
  DbRepairRestorePreview,
  DbRepairTarget,
  DbRepairWalCheckpoint,
} from './account/db_repair';
// A process-wide singleton (NOT bound to AccountSession): a single polling
// loop you mount/unmount db-watch tasks onto to watch their size for changes.
export { DbWatchService } from './account/db_watch';
export type {
  DbWatchOptions,
  DbChange,
  DbFileSize,
  DbChangeHook,
  DbWatchTask,
  DbWatchHandle,
} from './account/db_watch';

// nt_msg.db watch task: fans every file change into onDbChanged (always) +
// onNewMessages (rowid-delta). Mount the returned task on a DbWatchService.
export { createNtMsgDbHook, setProxyMessageReadSharing } from './account/nt_msg_hook';
export type { NewMessages, NtMsgHooks } from './account/nt_msg_hook';

// 群关键词提醒：和 SSE 推送共用 createNtMsgDbHook，监听新插入的群消息，按用户
// 为每个群配置的关键词匹配。命中结果交给上层弹通知 + 写 unread 2006 高亮。
export {
  GroupKeywordService,
  matchesRule,
  normalizeGroupKeywordRules,
} from './account/group_keyword';
export type {
  GroupKeywordEntry,
  GroupKeywordRule,
  GroupKeywordRules,
  GroupKeywordHit,
  GroupKeywordOptions,
} from './account/group_keyword';

// SSE 消息推送：监听 nt_msg.db（同 db_watch_listen 的实现路径），防抖 + seq 跳变
// 阈值合并后把事件 POST 到用户配置的推送地址。
export {
  SsePushService,
  normalizeSsePushUrl,
  postSsePushEvents,
  testSsePushTarget,
} from './account/sse_push';
export type {
  SsePushTarget,
  SsePushOptions,
  SsePushEvent,
  SseMessageEvent,
  SseMassEvent,
  SsePushPayload,
} from './account/sse_push';

// ---- web cgi (group notice write / sign-in / album upload / qzone write) ----
export {
  WebQueryService,
  HonorType,
  computeBkn,
  fetchVipInfo,
  normalizeVipPayload,
  parseExpireTime,
  WebAuthError,
  setGroupNotice,
  deleteGroupNotice,
  uploadGroupNoticeImage,
  resolveGroupNoticeOptions,
  parseGroupNoticeImageUploadResponse,
  GROUP_NOTICE_TYPE_NORMAL,
  GROUP_NOTICE_TYPE_NEW_MEMBERS,
  fetchDaySignedList,
  mapDaySignedList,
  dayYmd,
  uploadGroupAlbumImage,
  createGroupAlbum,
  modifyGroupAlbum,
  deleteGroupAlbum,
  getGroupAlbumUploadPermission,
  setQzoneLike,
  commentQzoneMsg,
  getQzonePublicCapabilities,
  getQzonePublicFeeds,
  getQzonePublicFeedDetail,
  getQzonePublicComments,
  getQzonePublicReplies,
  setQzonePublicUpvote,
  setQzonePublicLike,
  setQzonePublicCommentLike,
  setQzonePublicFollow,
  commentQzonePublic,
  replyQzonePublic,
  deleteQzonePublicComment,
  deleteQzonePublicReply,
  forwardQzonePublicFeed,
} from './account/web';
export type {
  GroupNotice,
  GroupNoticeImage,
  SetGroupNoticeOptions,
  ResolvedGroupNoticeOptions,
  SignedListMember,
  FetchDaySignedListParams,
  GroupAlbum,
  CreateGroupAlbumParams,
  ModifyGroupAlbumParams,
  DeleteGroupAlbumParams,
  GroupAlbumUploadPermission,
  UploadGroupAlbumImageParams,
  QzoneCommentResult,
  HonorMember,
  WebCredential,
  WebCredentialProviderOptions,
  WebNative,
  WebTokens,
  FriendMutualMark,
  FriendMarkCategory,
  FriendMark,
  FriendMarkLevel,
  RawVipUserInfo,
  QzonePublicFeed,
  QzonePublicComment,
  QzonePublicContent,
  QzonePublicFeedsPage,
  QzonePublicJson,
  QzonePublicUser,
} from './account/web';
export { WebCredentialProvider } from './account/web';
export type {
  GiftMallGift,
  GiftMallVipInfo,
  GiftMallTab,
  GiftMallSubTab,
  GiftMallBuyItemOptions,
  GiftMallBuyItemRequest,
  GiftMallBuyItemResponse,
  GiftMallGiftListOptions,
  GiftMallGiftListResponse,
  GiftMallAIDiscStatusResponse,
  GiftMallHomePageExtraResponse,
  GiftMallSearchOptions,
  GiftMallSearchResponse,
  GiftMallSingleGiftInfoResponse,
  GiftMallVipInfoResponse,
  GiftMallWallItem,
  GiftMallWallOptions,
  GiftMallWallResponse,
} from '@weqbot/protocol';

// ---- account protocol services (oidb/trpc packets) ----
export { GapHistoryService } from './account/gap_history';
export { RoamingBackfillManager } from './account/roaming_backfill';
export type {
  RoamingJobOptions,
  RoamingTarget,
  RoamingJob,
  RoamingJobStatus,
  RoamingAttempt,
  RoamingTargetPlan,
  RoamingInterval,
} from './account/roaming_backfill';
export type { GapFetchedMessage, GapFetchResult } from './account/gap_history';
export { GroupFileService } from './account/group_file';
export { collectionSearchDocument } from './account/collection_search';
export type { GroupFileItem, GroupFolderItem, GroupFileListing } from './account/group_file';

export { GroupAlbumMediaService } from './account/group_album_media';
export type {
  GroupAlbumFeedRequest,
  GroupAlbumFeedPage,
  GroupAlbumFeedComment,
} from './account/web/group_album_feed';
export type {
  AlbumMedia,
  AlbumMediaImage,
  AlbumMediaPage,
  AlbumMediaUrl,
  AlbumPhotoUrl,
} from './account/group_album_media';

export {
  MediaUrlService,
  mediaNodeFromElement,
  downloadUrlToFile,
  mediaSignature,
} from './account/media_url';
export { managedMediaDownload } from './account/managed_media_download';
export { prepareFavoriteEmojiElements } from './account/favorite_emoji_send';
export type { MediaElement, GroupFileDownload, DownloadOutcome } from './account/media_url';
export { PeerStatsService } from './account/peer_stats';
export { PeerDressService } from './account/peer_dress';
export { ProfileExtrasService } from './account/profile_extras';
export {
  ChatQqShowService,
  DEFAULT_QQ_SHOW_CACHE_MINUTES,
  QQ_SHOW_CACHE_MAX_MINUTES,
  QQ_SHOW_CACHE_MIN_MINUTES,
  QQ_SHOW_FETCH_CONCURRENCY,
} from './account/qq_show';
export type { ChatQqShowOptions, QqShowResolved } from './account/qq_show';
export {
  EMPTY_STOP as QQSHOW_GALLERY_EMPTY_STOP,
  MAX_PROBE as QQSHOW_GALLERY_MAX_PROBE,
  QQSHOW_GALLERY_START,
  scanQqShowGallery,
} from './account/qq_show_gallery';
export type {
  QqShowGalleryEvent,
  QqShowGalleryItem,
  QqShowGalleryOptions,
} from './account/qq_show_gallery';
export {
  ShowEmojiCatalog,
  buildShowEmojiReserve,
  findShowEmojiPack,
  groupShowEmojiPacks,
  parseShowEmojiCatalog,
  SHOW_EMOJI_TYPE,
} from './account/show_emoji';
export type {
  ShowEmojiCatalogFile,
  ShowEmojiCatalogOptions,
  ShowEmojiFrame,
  ShowEmojiPack,
  ShowEmojiReserve,
  ShowEmojiVariant,
} from './account/show_emoji';
export {
  CustomEmojiRecentService,
  CUSTOM_EMOJI_RECENT_MAX,
  CUSTOM_EMOJI_RECENT_TTL_DAYS,
} from './account/custom_emoji_recent';
export type {
  CustomEmojiRecentEntry,
  CustomEmojiRecentOptions,
} from './account/custom_emoji_recent';
export { ChatImageOcrService } from './account/ocr_image';
export type { ChatImageOcrParams, ChatImageOcrResult } from './account/ocr_image';
export { InteractionService } from './account/interaction';
export type {
  SendPokeParams,
  SendGroupSignupServiceParams,
  SendGroupJoinRequestServiceParams,
} from './account/interaction';
export { GroupModerationService } from './account/group_moderation';
export { GroupGiftService } from './account/group_gift';
export { LocationShareService } from './account/lbs_share';
export type {
  LocationShareTarget,
  StartLocationShareServiceParams,
  ReportLocationServiceParams,
  QueryLocationServiceParams,
  SendShareCardParams,
} from './account/lbs_share';
export { AccountWriteService } from './account/account_write';
export type { AccountWriteIdentity, AccountWriteOutcome } from './account/account_write';
export type {
  RecallMessageParams,
  SetMemberCardServiceParams,
  KickMemberServiceParams,
  MuteMemberServiceParams,
  SetAdminServiceParams,
} from './account/group_moderation';
export { FlashTransferService } from './account/flash_transfer';
export {
  joinRegion,
  LbsService,
  stripRegionPrefix,
  toLbsPlace,
  toLbsResolvedAddress,
} from './account/lbs';
export type { LbsPlace, LbsResolvedAddress } from './account/lbs';
export {
  buildMediaElement,
  buildTextElements,
  decimalCoordinate,
  MessageSendService,
  requireArkJson,
  toOutcome,
} from './account/message_send';
export type {
  MediaSource,
  PttWaveformSource,
  ResolvedSendTarget,
  SendArkCardParams,
  SendContactCardOutcome,
  SendContactCardParams,
  SendDress,
  SendElement,
  SendElementsParams,
  PreparedChatFont,
  SendForwardMessageParams,
  SendForwardNodeInput,
  SendForwardOutcome,
  SendLocationCardOutcome,
  SendLocationCardParams,
  SendMediaParams,
  SendMessageOutcome,
  SendPeerType,
  SendScene,
  SendTextParams,
} from './account/message_send';
export {
  FlashTransferFilesService,
  FlashTransferDownloadManager,
  FlashTransferClient,
  FlashTransferResolver,
} from './account/flashtransfer';
export type {
  FlashListFile,
  FlashListResult,
  FlashSelection,
  FlashDownloadFile,
  FlashDownloadTask,
  FlashDownloadBatch,
  FlashTaskStatus,
} from './account/flashtransfer';
export type { PeerStats } from './account/peer_stats';

// ---- export pipeline (account/export) ----
export { findChatVoiceRef, toOnlineVoiceRequest } from './account/export';
export {
  fetchQzoneEmotionRange,
  exportGroupToJson,
  exportGroupToJsonl,
  exportGroupToTxt,
  iterateGroupMessages,
  toExportedMessage,
  elementToText,
  elementsToText,
  resolveGroupSenderPage,
  type GroupPageSenderMessage,
  type GroupPageSenderMember,
  type GroupPageSenderDeps,
  type GroupPageSenderResult,
  type GroupPageSenderDiagnostic,
  type ProjectedGroupPageSender,
  messageToText,
  formatTime,
} from './account/export';
export {
  collectOwnItems,
  collectReceivedItems,
  resolveOwnOriginals,
  writeEmojiBundle,
  scopeDirName,
  scopeLabel,
  canonicalHash,
  sniffImageExt,
} from './account/export';
export type {
  EmojiExportScope,
  EmojiExportItem,
  EmojiExportDeps,
  EmojiExportHooks,
  EmojiPreviewAddress,
  EmojiScopeSummary,
  EmojiResolveResult,
  EmojiWriteResult,
  FavEmojiRow,
} from './account/export';
export {
  ExportTaskManager,
  type ResourceExportRunContext,
  type ResourceExportSummary,
  type ResumableResourceRequest,
  type ExportMessageSource,
  type ExportResourceSource,
} from './account/export/task_manager';
export {
  describeViewerFile,
  discoverViewerSources,
  readViewerPage,
  resolveViewerMedia,
  type ExportViewerSource,
  type ExportViewerMessage,
  type ExportViewerPart,
  type ExportViewerConversation,
} from './account/export/viewer';
export {
  describeExportOutput,
  messageOutputFlags,
  exportOutputFileName,
  EXPORT_EXTENSION_PATTERN,
} from './account/export/output_shape';
export type {
  ExportOutputPlan,
  ExportOutputShape,
  ExportOutputCapabilities,
} from './account/export/output_shape';
export {
  normalizeExportSaveMode,
  copyExportSavePolicy,
  resolveExportSaveDirectory,
  resolveExportSaveFile,
  saveExportOutput,
} from './account/export/save_output';
export type {
  ExportSaveMode,
  ExportSavePolicy,
  ExportSaveState,
} from './account/export/save_output';
export { ExportScheduler } from './account/export/scheduler';
export { assertDestinationCapacity } from './account/export/storage_preflight';
export { inferOcrFailureKind } from './account/export';
export type {
  DressExportKinds,
  DressUsage,
  DressExportManifest,
  DressExportResult,
  DressExportFailure,
} from './account/export/dress_export';
export type {
  ScheduleConfig,
  ScheduleOptions,
  ScheduleConversation,
  ScheduleRangePreset,
  ScheduleRange,
  ScheduleOutcome,
  ScheduleTrigger,
  ScheduleInput,
  SchedulePatch,
  SchedulerDeps,
  ScheduledTask,
} from './account/export/scheduler';
export type {
  ExportFormat,
  ExportedMessage,
  ExportProgress,
  ProgressCallback as ExportProgressCallback,
  ExportResult,
  ExportSkippedRanges,
  GroupExportOptions,
  IterateOptions,
  SalvageSourceOptions,
  ExportTask,
  TaskStatus,
  TaskProgress,
  MarketPackDeps,
  MarketPackDownloadItem,
  EmojiPackDeps,
  EmojiPackScope,
  EmojiPackFormat,
  MediaDeps,
  MediaExportOptions,
  DecodeSilk,
  TranscribeVoiceFn,
  TranscribeOutcome,
  OnlineTranscribeFn,
  OnlineTranscribeRequest,
  OnlineTranscribeOutcome,
  OcrImageFn,
  OcrImageOutcome,
  OcrFilterFn,
  OcrFilterOutcome,
  OcrOnlineImageFn,
  OcrOnlineRequest,
  OcrExportSummary,
  OcrResultEntry,
  OcrFailureKind,
  StageLog,
  StageProgress,
} from './account/export';

// ---- 旧 daemon 协议兼容：仅用于升级退役，不再拉起独立服务 ----
// 只对外暴露退役迁移需要的两个入口；分帧细节留在 daemon/ 内部。
export { pingDaemon, daemonStop } from './daemon/client';

// ---- common (account-independent helpers) ----
export { ModelStore } from './common/model_store';
export { writeFileAtomic, writeFileAtomicSync } from './common/atomic_write';
export type {
  ModelFile,
  ModelEntry,
  ModelDiskState,
  ModelDownloadProgress,
} from './common/model_store';
export { VoiceTranscribeService, VOICE_MODELS, getVoiceModel } from './common/voice_transcribe';
export type {
  TranscribeModelInfo,
  TranscribeModelFile,
  TranscribeModelStatus,
  DownloadProgress as VoiceDownloadProgress,
} from './common/voice_transcribe';
export {
  OcrModelService,
  OCR_MODELS,
  DEFAULT_OCR_MODEL_ID,
  LEGACY_OCR_MODEL_ID,
  ONNXRUNTIME_CPU_TARGETS,
  getOcrModel,
  localOcrBlocker,
} from './common/ocr_models';
export type {
  OcrModelInfo,
  OcrModelKind,
  OcrModelStatus,
  OcrDownloadProgress,
} from './common/ocr_models';
export {
  OCR_CACHE_SCHEMA_VERSION,
  OcrResultCache,
  isOriginalOcrVariant,
  ocrCacheFor,
  ocrCacheKey,
} from './common/ocr_cache';
export type {
  OcrCacheFilterHit,
  OcrCacheFrame,
  OcrCacheFrameVariant,
  OcrCacheIds,
  OcrCachePrefer,
  OcrCacheTextHit,
  OcrCacheTextInput,
} from './common/ocr_cache';
export {
  archiveHistoricalLogs,
  flushFileLogger,
  getActiveLogPath,
  getLogDir,
  getLogger,
  initLogger,
  logErrorContext,
  planExpiredLogs,
  pruneExpiredLogs,
} from './common/logger';
export {
  isHistoricalWeqLog,
  logFileSource,
  readLogFileChunk,
  readLogFileInfo,
  readLogFileRange,
  scanLogFiles,
} from './common/log_files';
export type { LogFileEntry, LogFileKind } from './common/log_files';
export type { LogFileCandidate } from './common/logger';
export { configureConsoleLogger, flushConsoleLogger } from './common/logger';
export {
  initRuntimeLogging,
  runtimeDiagnosticsMarkdown,
  updateRuntimeDiagnostics,
} from './common/runtime_diagnostics';
export { withLogOperation, currentOperationId } from './common/operation_log';
export { configureDevelopmentLogging } from './common/development_logging';
export { logRequest, logTransportError } from './common/request_log';
export { OperationError } from './common/operation_error';
export type { Logger, LoggerContext, LogLevel } from './common/logger';
export { getHost, setHost, withHost } from './common/host';
export {
  developmentDressToolsEnabled,
  requireDevelopmentDressTools,
} from './common/development_dress';
export type { AppAutostartStatus, HostBridge, SaveTarget } from './common/host';
export { JsonStore, readJsonFile, writeJsonFileAtomic } from './common/json_store';
export {
  GROUP_WPA_SUBCMD,
  buildGroupWpaDeepLink,
  encodeGroupWpaParam,
  decodeGroupWpaParam,
  parseGroupShareLocation,
  resolveGroupShareAuthKey,
} from './common/qq_group_join';
export type {
  GroupWpaParam,
  GroupShareTarget,
  GroupShareResolveOptions,
} from './common/qq_group_join';
export {
  sanitizeSegment,
  uniqueName,
  safeRelSegments,
  type SanitizeSegmentOpts,
} from './common/path_sanitize';
export { buildZip, extractFromZip, readZipEntries, writeZipFile } from './common/zip';
export type { ZipEntry, ZipWriteEntry } from './common/zip';
export {
  TtsService,
  TTS_VENDOR_CATALOG,
  getTtsCatalogEntry,
  getTtsCapabilities,
} from '@weq/agentlab';
export type {
  TtsVendor,
  TtsProviderConfig,
  TtsRefClip,
  TtsSynthesizeOptions,
  TtsSynthesizeResult,
  TtsCapabilities,
  TtsVendorCatalogEntry,
} from '@weq/agentlab';
export { buildBotExport, probeBotWebUi } from './account/agentlab_export';
export type {
  BotExportInput,
  BotExportResult,
  BotExportLlmProvider,
} from './account/agentlab_export';

export {
  getCollectionPageNetwork,
  type CollectionNetworkCursor,
  type CollectionNetworkOptions,
  type NetworkCollectionCursorPage,
} from './account/web/collection';

export {
  captureCollectionPages,
  sourceVersionHash,
  CollectionCaptureError,
  type CollectionCaptureCheckpoint,
  type CollectionCaptureOptions,
  type CollectionPageCapture,
} from './account/collection_capture';

export { runOwnedChild, type OwnedChildOptions, type OwnedChildResult } from './common/owned_child';

export { SharedPrompt } from './common/shared_prompt';
export { bootstrapWeqBackupFiles } from './bootstrap/backup_startup';
export { withSharedConfigLock } from './bootstrap/shared_config_lock';
export type { WeqFileStartup } from './bootstrap/backup_startup';
export { WEQ_BACKUP_SECTIONS, type WeqSelectiveBackup } from './common/backup_sections';
export type { WeqBackupHost } from './bootstrap/backup_host';
export { WeqBackupService } from './bootstrap/backup_service';
export { finishWeqBackupHostRestore, recordWeqRestoreWarnings } from './bootstrap/backup_restore';
export {
  WEQ_DEFAULTS_PATHS,
  WEQ_DEFAULTS_CONNECTIONS,
  WEQ_DEFAULTS_GROUPS,
} from './bootstrap/backup_defaults';
export type {
  WeqDefaultsChoice,
  WeqDefaultsPath,
  WeqDefaultsConnection,
  WeqDefaultsGroup,
} from './bootstrap/backup_defaults';
export { writeWeqBackupExclusive } from './bootstrap/backup_output';
export type { WeqBackupSelection } from './bootstrap/backup_service';
export {
  hasPendingWeqBackupRestore,
  applyPendingWeqBackupRestore,
  weqBackupRestoreStatus,
  pendingWeqClientSettings,
  acknowledgeWeqClientSettings,
  skipWeqClientSettings,
  reassignWeqClientSettings,
  cancelWeqBackupRestore,
} from './bootstrap/backup_restore';
export type { WeqRestoreChoice, WeqRestoreResult } from './bootstrap/backup_restore';
export { readWeqBackupFile } from './bootstrap/backup_clones';
export { WEQ_BACKUP_PARTS, WEQ_BACKUP_LIMITS } from './bootstrap/backup_bundle';
export type { WeqBackupPart, WeqBackupSummary } from './bootstrap/backup_bundle';
export type { StorageRoot, StorageUsageItem } from './bootstrap/storage_usage';
export { RUNTIME_DATA_NAMES as STORAGE_RUNTIME_DATA_NAMES } from './bootstrap/storage_usage';
export {
  selectStorageCleanupTargets,
  executeStorageCleanup,
  readStorageCleanupResult,
} from './bootstrap/storage_cleanup';
export type { StorageCleanupPlan, StorageCleanupResult } from './bootstrap/storage_cleanup';
export { ContactMetricsService, ContactMetricsOfflineError } from './account/contact_metrics';
export { DirectoryTimeReader } from './account/directory_times';
export type {
  ContactMetric,
  ContactMetricRows,
  ContactMetricsSnapshot,
  ContactMetricsProgress,
  ContactMetricsLaneKey,
  ContactMetricJob,
  ContactMetricJobFailure,
} from './account/contact_metrics';
export { RecentReactions } from './account/recent_reactions';
export {
  ContactHistoryService,
  encodeContactValue,
  decodeContactValue,
} from './account/contact_history';
export type {
  ContactObservation,
  ContactHistoryRow,
  ContactHistoryVersion,
} from './account/contact_history';
export {
  installContactHistoryCapture,
  CONTACT_HISTORY_CAPTURE,
} from './account/contact_history_capture';
export {
  QZONE_ARCHIVE_DEFAULTS,
  qzoneArchiveConfig,
  projectQzoneArchive,
} from './common/qzone_archive';
export type { QzoneArchiveConfig } from './common/qzone_archive';
export { DatabaseProgressTracker, databaseStepPercent } from './account/db_repair/progress';
export type {
  DatabaseTaskProgress,
  DatabaseStepProgress,
  DatabaseWorkProgress,
} from './account/db_repair/progress';
export {
  DatabaseMaintenance,
  DatabaseMaintenanceReports,
  renderDatabaseMaintenanceReport,
} from './account/db_repair';
export type {
  DatabaseMaintenanceSnapshot,
  DatabaseMaintenanceReport,
  DatabaseMaintenanceScope,
  DatabaseRepairMethod,
  DatabasePageLocation,
  DatabaseMaintenanceRow,
  DatabaseMaintenanceOperation,
} from './account/db_repair/maintenance_types';
