/**
 * `msg` — message-table accessors.
 *
 * One file per chat type (c2c.ts / group.ts) plus forward.ts for the 40900
 * cache and buddy_msg_fts.ts for the full-text-search index. The msg-table
 * accessors decode the 40800 BLOB through `@weq/codec` and surface the typed
 * `*Msg` shapes defined in `types.ts`.
 */

export { C2cMsgDb, CONVERSATION_GAP_SECONDS } from './c2c';
export type { C2cMsgDbOptions, C2cPartition } from './c2c';

export { GroupMsgDb } from './group';
export { withRecordedGroupSenderNames } from './group_sender_history';
export { isSenderUid } from './group';
export type { GroupMsgDbOptions } from './group';

export { ForwardMsgDb } from './forward';
export type { ForwardMsgDbOptions, ForwardCacheKind } from './forward';

export { BuddyMsgFtsDb } from './buddy_msg_fts';
export type { BuddyMsgFtsDbOptions } from './buddy_msg_fts';

export { GroupMsgFtsDb } from './group_msg_fts';
export type { GroupMsgFtsDbOptions } from './group_msg_fts';

export { rankHitsByRelevance, sortHitsNewestFirst } from './fts_content_search';
export type {
  FtsContentSearchBudget,
  FtsContentSearchResult,
  SearchFtsOptions,
  SearchFtsSort,
} from './fts_content_search';
export type { FtsRecordBounds } from './fts_record_candidates';

export { MsgSearchIndexDb } from './search_index';
export type { MsgSearchIndexOptions, MsgSearchIndexPage } from './search_index';
export { SourceMsgSearchDb } from './source_search';
export type {
  SourceSearchOptions,
  SourceSearchTarget,
  SourceSearchQuery,
  SourceSearchTable,
} from './source_search';

export { UnreadInfoDb } from './unread_info';
export type {
  UnreadInfoDbOptions,
  UnreadInfoResult,
  UnreadInfoTarget,
  UnreadInfoSnapshot,
  UnreadReadChange,
  UnreadHighlight,
  UnreadHighlightInput,
  HighlightKind,
} from './unread_info';

export { AntiRecallDb, compareAntiRecallRules, expectedAntiRecallTriggers } from './anti_recall';
export { AnnualReportIndexDb } from './annual_report_index';
export { MessageReadIndexDb } from './message_read_index';
export type { AnnualReportIndexInfo } from './annual_report_index';
export type {
  AntiRecallKind,
  AntiRecallInstalledTrigger,
  AntiRecallRuleStatus,
  AntiRecallTarget,
  AntiRecallTriggerInfo,
  RecallLogRow,
  RecallBaseline,
  RecallCursor,
  RecallConvSummary,
} from './anti_recall';

export {
  createGroupInteractionAggregator,
  type RawInteractionRow,
  type RawSentSpeechRow,
} from './group_interactions_agg';
export { decodeBody, decodeDress, emptyDressTally, mergeDressTally, tallyDressBlobs } from './util';
export type {
  C2cMsg,
  C2cPeerDayTally,
  C2cInitiationTally,
  SentWeekdayHourlyGrid,
  SentSpeechRow,
  DressTally,
  DressOutfitTally,
  GroupMsg,
  GroupTargetTop,
  GroupAtMeTop,
  GroupEchoLongest,
  GroupInteractionTally,
  BuddyMsgFtsHit,
  SeqWindow,
} from './types';

export type { AppendMsgFields, AppendMsgResult } from './append';
export type { BrowseCursor, BrowseFilter, BrowseDirection } from './browse';
