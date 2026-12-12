/**
 * GroupInfoService — fetch metadata related to groups (essence messages, members, etc.).
 */

import { randomUUID } from 'node:crypto';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { AccountSession } from '@weq/account';
import {
  groupPermission,
  qqResourceOwnedBy,
  type QQGroupOperation,
  type QQGroupPermissionContext,
  type QQGroupRole,
} from '../common/qq_permissions';
import type { ContactMetricsService } from './contact_metrics';
import type { ContactHistoryService } from './contact_history';
import { GroupMemberRosterCache } from './group_member_roster';
import { GroupProfileReader } from './group_profile';
import { GroupMemberPreviewReader, GROUP_PREVIEW_CANDIDATES } from './group_member_preview';
import type { NtHelperBinding } from '@weq/native';
import {
  FetchGroupMemberListPage,
  GetAdminPermissions,
  GetGroupJoinInfo,
  GetGroupMessagePolicies,
  GetGroupOperationInfo,
  type GroupOperationInfo,
  type GroupMemberListItem,
  type GroupMessagePolicySnapshot,
} from '@weqbot/protocol';

/** 在线群成员缓存时长：0xFE7_3 高频会风控，60s 是 SnowLuma 验证过的折中值。 */
const ONLINE_MEMBERS_TTL_MS = 60_000;
/** 单群翻页上限，兜底防止服务端 token 不收敛。 */
const ONLINE_MEMBERS_MAX_PAGES = 200;

type OnlineMemberRole = Pick<GroupMemberListItem, 'uin' | 'permission'>;

function onlineMemberRole(permission: number): QQGroupRole | undefined {
  switch (permission) {
    case 1:
      return 'owner';
    case 2:
      return 'admin';
    case 0:
    case 4:
      return 'member';
    default:
      return undefined;
  }
}
import type {
  GroupEssence,
  GroupMemberLevelInfo,
  GroupDetail,
  GroupBulletin,
  GroupMember,
  GroupNotify,
  GroupExt,
  GroupTodo,
  BrowseCursor,
} from '@weq/db';
import { isSenderUid, withDatabaseWorkload } from '@weq/db';
import type { Element } from '@weq/codec';
import { MsgType } from '@weq/codec/proto/msg/40900';
import { toRenderElements, type RenderElement } from './msg_view';
import { GroupNotifyService } from './group_notify';
import {
  JOIN_BATCH_WINDOW_SECONDS,
  buildJoinBatchReport,
  type GroupJoinBatchReport,
} from './join_batches';
import {
  DEFAULT_CONVERSATION_MAX_EDGES,
  DEFAULT_CONVERSATION_WINDOW_SECONDS,
  buildConversationGraph,
  type ConversationMessage,
  type ConversationGraphEdge,
} from './conversation_graph';
import { segmentWords } from './text_segment';
import { AnalyticsMessageSource, type AnalyticsCacheSource } from './analytics_source';
import {
  analyticsBrowseFilter,
  analyticsDayParts,
  validateAnalyticsRange,
  type AnalyticsRange,
} from '../common/analytics_time';
import {
  buildWeekKeys,
  dailyToWeekly,
  seriesForWeeks,
  weekStartKey,
  type WeeklyCount,
} from './analytics_weeks';

export interface GroupEssenceContentView {
  msgSeq: number;
  msgRandom: number;
  senderUin: string;
  senderNick: string;
  senderTime: number;
  operatorUin: string;
  operatorNick: string;
  operatorTime: number;
  content: Array<{ type: number; text?: string; imageUrl?: string; [key: string]: unknown }>;
  canRemove: boolean;
}

interface GroupEssenceWebQuery {
  getGroupEssence(groupCode: string, pageStart?: number, pageLimit?: number): Promise<unknown[]>;
  getGroupEssencePage?(
    groupCode: string,
    pageStart?: number,
    pageLimit?: number,
  ): Promise<{ messages: unknown[]; complete: boolean }>;
}

/** Message count ranking entry. */
export interface GroupMessageRankingItem {
  uid: string;
  uin: string;
  displayName: string;
  messageCount: number;
  /**
   * 所选区间内**每周发言数**（与 `GroupStatsReport.timeline` 的周口径一致）。
   * 成员卡里的 sparkline 用它；其它调用方（成员排行）不传。
   */
  weekly?: number[];
}

/** Per-member analytics result. */
export interface GroupMemberAnalytics {
  statistics: {
    totalMessages: number;
    textMessages: number;
    imageMessages: number;
    voiceMessages: number;
    videoMessages: number;
    emojiMessages: number;
    otherMessages: number;
    firstMessageTime: number | null;
    lastMessageTime: number | null;
    activeDays: number;
  };
  timeDistribution: Record<number, number>;
  /** Top segmented words (分词后的高频词), @-mentions excluded. */
  commonPhrases: Array<{ phrase: string; count: number }>;
  /** Top QQ faces, carrying faceId so the renderer can draw the real emoji. */
  commonEmojis: Array<{ faceId: number; faceText: string; count: number }>;
}

/**
 * 一条群待办：横幅摘要（来自 `group_todo_top_banner`）+ 原消息的渲染元素
 * （按 seq/random 回 `group_msg_table` 取）。`messageFound = false` 表示本地消息库
 * 里没有这条原消息 —— 此时 `elements` 为空，只有摘要可用。
 */
export interface GroupTodoView extends GroupTodo {
  /** 原消息的渲染元素（与聊天页同一套 `RenderElement`：text / pic / file / ark …）。 */
  elements: RenderElement[];
  /** 原消息发送者 uid。 */
  senderUid: string;
  /** 原消息发送时间（unix 秒）。 */
  sendTime: number;
  /** 本地消息库里是否找到了原消息。 */
  messageFound: boolean;
}

/** One word for the group word cloud. */
export interface GroupWordCloudItem {
  word: string;
  count: number;
}

/** Daily message count for the contribution-style heatmap (绿墙). */
export interface GroupDailyActivityItem {
  /** Local date, `YYYY-MM-DD`. */
  date: string;
  count: number;
}

/** 全历史时间轴：不随所选区间变化（绿墙、GitHub 式周柱状图都吃它）。 */
export interface GroupStatsTimeline {
  firstMessageTime: number | null;
  lastMessageTime: number | null;
  daily: GroupDailyActivityItem[];
  weekly: WeeklyCount[];
}

/** 本次统计实际覆盖的区间（unix 秒；无数据时为 null）。 */
export interface GroupStatsRange {
  startTime: number | null;
  endTime: number | null;
  /** true = 调用方没传区间，服务层按「最近一年」自动确定。 */
  defaulted: boolean;
}

/** One of my groups plus my own member level in it. */
export interface SelfGroupLevel {
  code: string;
  name: string;
  memberCount: number;
  /** My member level in this group (0 when unknown). */
  myLevel: number;
}

/**
 * A single-pass aggregate of one group's chat activity — the raw data behind the
 * WeQ 助手「群数据周报」推文. Everything the four analytics views (发言排行 / 活跃时段 /
 * 每日热力图 / 词云) need, computed in ONE table scan so the cached snapshot is cheap
 * to (re)build. `group` is filled in by the caller (see pickTopSelfLevelGroup).
 */
export interface GroupStatsReport {
  totals: {
    totalMessages: number;
    textMessages: number;
    imageMessages: number;
    voiceMessages: number;
    videoMessages: number;
    emojiMessages: number;
    otherMessages: number;
    /** Distinct days with ≥1 message. */
    activeDays: number;
    /** Distinct senders. */
    speakerCount: number;
    firstMessageTime: number | null;
    lastMessageTime: number | null;
  };
  ranking: GroupMessageRankingItem[];
  timeDistribution: Record<number, number>;
  /** 所选区间内每天的条数（随选择变化）。 */
  daily: GroupDailyActivityItem[];
  words: GroupWordCloudItem[];
  /** 真正生效的统计区间。 */
  range: GroupStatsRange;
  /** 全历史时间轴（不随区间变化）。 */
  timeline: GroupStatsTimeline;
  /** 区间周序列（周一起点），成员卡 sparkline 与选中区间对齐。 */
  weeks: string[];
}

/** 入群批次的类型与纯函数在 ./join_batches，这里只做转出。 */
export type {
  GroupJoinBatchMember,
  GroupJoinBatch,
  GroupJoinBatchReport,
} from './join_batches';

/** 会话力图的类型与纯函数在 ./conversation_graph，这里只做转出。 */
export type {
  ConversationGraphNode,
  ConversationGraphEdge,
  ConversationGraphResult,
} from './conversation_graph';

/** 力图节点 + 渲染需要的身份信息（昵称 / QQ 号）。 */
export interface ConversationGraphNodeView {
  uid: string;
  uin: string;
  displayName: string;
  messageCount: number;
  conversationCount: number;
  /** 与他人拉力之和。 */
  pull: number;
}

/** 小团体力图：会话切分结果 + 带昵称的节点。 */
export interface GroupConversationGraphReport {
  windowSeconds: number;
  conversationCount: number;
  messageCount: number;
  nodes: ConversationGraphNodeView[];
  edges: ConversationGraphEdge[];
  totalPairs: number;
}

/** One user that shares ≥2 groups with me, for the relation graph. */
export interface RelationGraphNode {
  uid: string;
  uin: string;
  nick: string;
  remark?: string;
  card: string;
  /** Number of my groups this user is also in. */
  groupCount: number;
  /** The shared group codes (used to derive edges client-side). */
  groupCodes: string[];
  /** 0 when unknown (non-friend / not cached). */
  intimacy: number;
  isFriend: boolean;
}

/** One of my groups, with how many returned nodes it contains. */
export interface RelationGraphGroup {
  code: string;
  name: string;
  remark?: string;
  memberCount: number;
  /** How many of the returned nodes belong to this group. */
  sharedCount: number;
  /** My own member level in this group (0 when unknown). */
  myLevel: number;
}

export interface RelationGraphData {
  selfUin: string;
  nodes: RelationGraphNode[];
  groups: RelationGraphGroup[];
  scannedGroups: number;
  builtAt: number;
  revision?: string;
}

export interface RelationGraphSummary {
  revision: string;
  groups: number;
  people: number;
  pairs: number;
}

interface RelationGraphSnapshot {
  data: RelationGraphData & { revision: string };
  summary?: Promise<RelationGraphSummary>;
  details?: Promise<RelationGraphData>;
}

async function summarizeRelationGraph({
  data,
}: RelationGraphSnapshot): Promise<RelationGraphSummary> {
  const groups = data.groups.length;
  const groupIndex = new Map(data.groups.map((group, index) => [group.code, index]));
  const pairs = new Set<number>();
  const possiblePairs = (groups * (groups - 1)) / 2;
  let processed = 0;
  let deadline = performance.now() + 4;
  for (const node of data.nodes) {
    const indices = node.groupCodes.map((code) => groupIndex.get(code)!);
    for (let i = 0; i < indices.length; i++) {
      const a = indices[i]!;
      for (let j = i + 1; j < indices.length; j++) {
        const b = indices[j]!;
        pairs.add(a < b ? a * groups + b : b * groups + a);
        if ((++processed & 511) === 0 && performance.now() >= deadline) {
          await yieldToEventLoop();
          deadline = performance.now() + 4;
        }
      }
    }
    if (pairs.size === possiblePairs) break;
  }
  return { revision: data.revision, groups, people: data.nodes.length, pairs: pairs.size };
}

/** QQ 群管家 — a bot present in many groups; never a meaningful graph node. */
const EXCLUDED_UINS = new Set<string>(['2854196310']);
/** Members scanned per group (active members; large groups are capped). */
const MEMBER_SCAN_LIMIT = 5000;
/** Only users sharing at least this many of my groups become nodes. */
const MIN_SHARED_GROUPS = 2;

export class GroupInfoService {
  private readonly memberPreviews = new GroupMemberPreviewReader();

  async getMemberPreview(code: string, onlineAllowed = false) {
    const groupId = Number(code);
    const convert = (rows: GroupMemberListItem[]): GroupMember[] =>
      rows.map((row) => ({
        groupCode: BigInt(code),
        uid: row.uid,
        uin: BigInt(row.uin),
        card: row.card,
        nick: row.nickname,
        joinTime: row.joinTime,
        lastSpeakTime: row.lastSentTime,
        muteUntil: row.shutUpTime,
        adminFlag: row.permission === 1 || row.permission === 2 ? 1 : 0,
        memberFlag: 0,
        // 在线成员协议没有 64022，只能按自动策略展示。
        titleDisplay: null,
        customTitle: row.specialTitle,
        memberLevel: row.level,
      }));
    const result = await this.memberPreviews.read(`${code}:${onlineAllowed}`, {
      local: () =>
        this.session.groupMembers.listMembersInGroup(BigInt(code), GROUP_PREVIEW_CANDIDATES, 0),
      friends: async () =>
        new Set(
          (await this.session.buddies.listBuddies()).flatMap((row) => [row.uid, String(row.uin)]),
        ),
      cached: () => {
        const value = this.onlineMembersCache.get(groupId);
        return value &&
          this.online &&
          value.pid === this.online.resolvePid() &&
          performance.now() - value.at < ONLINE_MEMBERS_TTL_MS
          ? convert(value.members.slice(0, GROUP_PREVIEW_CANDIDATES))
          : [];
      },
      online:
        onlineAllowed && this.online
          ? async () => {
              const online = this.online!;
              const pid = online.resolvePid();
              const fetch = () => FetchGroupMemberListPage.invoke(online.nt, pid, { groupId });
              const page = await (this.contactMetrics
                ? this.contactMetrics.schedule(`member-preview:${code}`, fetch)
                : fetch());
              if (online.resolvePid() !== pid) throw new Error('QQ 运行时已切换');
              return convert(page.members);
            }
          : undefined,
    });
    return { ...result, members: this.applyMemberRoles(BigInt(code), result.members) };
  }
  private contactHistory?: ContactHistoryService;
  private readonly groupProfiles: GroupProfileReader;
  contactMetrics?: ContactMetricsService;
  contactMembersObserved?: (groupId: number, members: GroupMemberListItem[]) => Promise<void>;
  onMemberRolesChanged?: (groupId: number) => void;

  contactMembershipSnapshot(friendUids: string[], groupCodes?: readonly string[]) {
    return this.session.groupMembers.contactMembershipSnapshot(friendUids, groupCodes);
  }
  private readonly groupNotifyService: GroupNotifyService;
  /** Per-session relation-graph cache (group membership is near-static). */
  private relationGraphCache: RelationGraphSnapshot | null = null;
  /** In-flight build, so concurrent callers share one heavy scan. */
  private relationGraphBuilding: Promise<RelationGraphSnapshot> | null = null;
  private memberRosterRevision = 0;
  private memberRosterCache?: GroupMemberRosterCache;
  /** Optional Web query service for fetching essence message content. */
  private webQueryService?: GroupEssenceWebQuery;
  private operationGuard?: () => void;
  private operationStates = new Map<
    string,
    {
      at: number;
      expiresAt: number;
      failures: number;
      pid: number;
      value: GroupOperationInfo | null;
    }
  >();
  private operationReads = new Map<string, Promise<GroupOperationInfo | null>>();

  setOperationGuard(guard: () => void): void {
    this.operationGuard = guard;
  }

  /** 在线群成员缓存：groupId → { at, members }。 */
  private onlineMembersCache = new Map<
    number,
    { at: number; pid: number; members: GroupMemberListItem[] }
  >();
  private onlineMembersExpiry?: ReturnType<typeof setTimeout>;
  /** 同一群的并发拉取合并，避免 0xFE7_3 被并发打爆触发风控。 */
  private onlineMembersInflight = new Map<number, Promise<GroupMemberListItem[]>>();
  private memberRoleReads = new Map<number, number>();
  private memberRoleSnapshots = new Map<
    number,
    { pid: number; byUid: Map<string, OnlineMemberRole> }
  >();
  private messagePoliciesInflight?: { pid: number; task: Promise<GroupMessagePolicySnapshot[]> };
  private analysis: AnalyticsMessageSource;

  constructor(
    private readonly session: AccountSession,
    private readonly online?: {
      nt: Pick<NtHelperBinding, 'sendOidbPacket'>;
      resolvePid: () => number;
    },
  ) {
    this.groupProfiles = new GroupProfileReader(online, () => this.contactMetrics);
    this.groupNotifyService = new GroupNotifyService(session);
    this.analysis = new AnalyticsMessageSource(session);
  }

  setAnalysisCache(cache: AnalyticsCacheSource): void {
    this.analysis = new AnalyticsMessageSource(this.session, cache);
  }

  setMemberRosterCache(root: string): void {
    this.memberRosterCache = new GroupMemberRosterCache(root);
  }

  setGroupProfileCache(root: string): void {
    this.groupProfiles.setCache(root);
  }

  setContactHistory(history: ContactHistoryService): void {
    this.contactHistory = history;
    this.groupProfiles.history = history;
    if (this.memberRosterCache) this.memberRosterCache.history = history;
  }

  async getExtendedProfile(
    groupId: number,
    refresh = false,
    force = false,
    priority = 0,
    { readLocalJoinTime = true } = {},
  ) {
    const result = await this.groupProfiles.read(groupId, refresh, force, priority);
    let joinedAt = result.profile?.joinedAt ?? null;
    let localJoinedAt: number | undefined;
    if (joinedAt === null && readLocalJoinTime) {
      try {
        const member = this.session.selfUid
          ? await this.session.groupMembers.getMember(BigInt(groupId), this.session.selfUid)
          : (
              await this.session.groupMembers.getMembersByUins(BigInt(groupId), [
                BigInt(this.session.context.uin),
              ])
            )[0];
        if (member?.memberFlag === 0 && member.joinTime > 1) localJoinedAt = member.joinTime;
      } catch {
        /* 在线资料仍可交付；本地本人记录缺失不触发全群查询。 */
      }
    }
    // 再检查账号读取生命周期，拒绝本地查询期间关闭后的迟到结果。
    this.groupProfiles.assertActive();
    if (result.profile && result.updatedAt)
      await this.contactMetrics?.project(
        `group:${groupId}`,
        {
          grade: result.profile.grade,
          freezeState: result.profile.freezeState,
          ...(joinedAt === null ? {} : { joinedAt }),
        },
        result.updatedAt,
      );
    if (joinedAt === null) {
      const previous = this.contactMetrics
        ? (await this.contactMetrics.row(`group:${groupId}`)).joinedAt?.value
        : undefined;
      if (localJoinedAt !== undefined) {
        joinedAt = localJoinedAt;
        if (typeof previous !== 'number' || previous <= 1)
          await this.contactMetrics?.record(`group:${groupId}`, { joinedAt });
      } else if (typeof previous === 'number' && previous > 1) joinedAt = previous;
      else if (result.source === 'online' && result.updatedAt)
        await this.contactMetrics?.project(
          `group:${groupId}`,
          { joinedAt: null },
          result.updatedAt,
        );
    }
    if (result.error)
      for (const field of ['grade', 'freezeState'] as const)
        await this.contactMetrics?.failed(`group:${groupId}`, field, result.error);
    return { ...result, joinedAt };
  }

  disposeGroupProfiles(): void {
    this.groupProfiles.dispose();
    if (this.onlineMembersExpiry) clearTimeout(this.onlineMembersExpiry);
    this.onlineMembersExpiry = undefined;
    this.onlineMembersCache.clear();
    this.memberRoleSnapshots.clear();
  }

  /** 复用完整在线分页，只更新名单，不触发联系人其他指标的观察回调。 */
  async refreshGroupMembers(code: string): Promise<number> {
    if (!this.memberRosterCache) throw new Error('群成员缓存未就绪');
    const members = await this.fetchOnlineMembers(Number(code), {
      force: true,
      priority: 1,
      observe: false,
    });
    await this.memberRosterCache.save(
      code,
      members.map((member) => ({
        uid: member.uid,
        uin: String(member.uin),
        nick: member.nickname,
        card: member.card,
        memberLevel: member.level,
      })),
    );
    this.relationGraphCache = null;
    this.memberRosterRevision++;
    return members.length;
  }

  async getJoinInfo(groupId: number) {
    if (!this.online) throw new Error('QQ 在线能力未就绪');
    return GetGroupJoinInfo.invoke(this.online.nt, this.online.resolvePid(), {
      groupId,
      includeQuestion: false,
    });
  }

  async getMessagePolicy(groupId: number): Promise<GroupMessagePolicySnapshot> {
    if (!this.online) throw new Error('QQ 在线能力未就绪');
    const { nt, resolvePid } = this.online;
    const pid = resolvePid();
    let pending = this.messagePoliciesInflight;
    if (!pending || pending.pid !== pid) {
      const task = GetGroupMessagePolicies.invoke(nt, pid).finally(() => {
        if (this.messagePoliciesInflight?.task === task) this.messagePoliciesInflight = undefined;
      });
      pending = { pid, task };
      this.messagePoliciesInflight = pending;
    }
    const rows = await pending.task;
    if (resolvePid() !== pid) throw new Error('QQ 运行时已切换，请重新读取消息策略');
    if (this.contactHistory)
      await this.contactHistory
        .capture(
          rows.map((value) => ({
            entity: `group:${value.groupId}`,
            category: 'messagePolicy',
            source: 'online',
            value,
            at: Date.now(),
          })),
        )
        .catch((error: unknown) => {
          this.contactHistory!.lastError = String(error);
        });
    const target = rows.find((row) => row.groupId === groupId);
    if (!target) throw new Error('服务端未返回该群的消息策略');
    return target;
  }

  /**
   * 在线拉取群成员列表（OIDB 0xFE7_3），带 60s TTL 缓存与并发合并。
   *
   * 0xFE7_3 高频会触发腾讯风控，所以这里**不暴露无缓存的实时接口**：
   * `force` 也只是跳过缓存读、仍然走 inflight 合并。离线账号抛错，由调用方回退
   * 到本地 `group_member3`。
   */
  async fetchOnlineMembers(
    groupId: number,
    options: { force?: boolean; priority?: number; observe?: boolean } = {},
  ): Promise<GroupMemberListItem[]> {
    if (!this.online) throw new Error('该账号当前不在线，无法拉取在线群成员。');
    this.groupProfiles.assertActive();
    const cached = this.onlineMembersCache.get(groupId);
    if (
      !options.force &&
      cached?.pid === this.online.resolvePid() &&
      performance.now() - cached.at < ONLINE_MEMBERS_TTL_MS
    ) {
      return cached.members;
    }
    const inflight = this.onlineMembersInflight.get(groupId);
    if (inflight) return inflight;

    const task = (async () => {
      const { nt, resolvePid } = this.online!;
      const all: GroupMemberListItem[] = [];
      const pid = resolvePid();
      const tokens = new Set<string>();
      let token = '';
      for (let page = 0; page < ONLINE_MEMBERS_MAX_PAGES; page += 1) {
        if (resolvePid() !== pid) throw new Error('QQ 运行时已切换');
        const fetchPage = () =>
          FetchGroupMemberListPage.invoke(nt, pid, {
            groupId,
            ...(token ? { token } : {}),
          });
        const result = this.contactMetrics
          ? await this.contactMetrics.schedule(
              `members:${groupId}:${token}`,
              fetchPage,
              options.priority,
            )
          : await fetchPage();
        all.push(...result.members);
        if (resolvePid() !== pid) throw new Error('QQ 运行时已切换');
        if (!result.token) {
          this.groupProfiles.assertActive();
          const members = [...new Map(all.map((member) => [String(member.uin), member])).values()];
          this.onlineMembersCache.delete(groupId);
          this.onlineMembersCache.set(groupId, { at: performance.now(), pid, members });
          this.scheduleOnlineMembersExpiry();
          if (options.observe !== false) await this.contactMembersObserved?.(groupId, members);
          return members;
        }
        if (tokens.has(result.token)) throw new Error('群成员分页游标重复，未返回截断名单');
        tokens.add(result.token);
        token = result.token;
      }
      throw new Error('群成员分页超过上限，未返回截断名单');
    })().finally(() => {
      this.onlineMembersInflight.delete(groupId);
    });
    this.onlineMembersInflight.set(groupId, task);
    return task;
  }

  private scheduleOnlineMembersExpiry(): void {
    if (this.onlineMembersExpiry) return;
    const oldest = this.onlineMembersCache.values().next().value;
    if (!oldest) return;
    const delay = Math.max(0, Math.ceil(oldest.at + ONLINE_MEMBERS_TTL_MS - performance.now()));
    this.onlineMembersExpiry = setTimeout(() => {
      this.onlineMembersExpiry = undefined;
      const now = performance.now();
      for (const [group, entry] of this.onlineMembersCache) {
        if (now - entry.at < ONLINE_MEMBERS_TTL_MS) break;
        this.onlineMembersCache.delete(group);
      }
      this.scheduleOnlineMembersExpiry();
    }, delay).unref();
  }

  /** 群通知或写操作成功后，等旧分页结束，再读变更后的完整名单。 */
  async syncMemberRoles(groupId: number, fresh = false) {
    const pid = this.online?.resolvePid();
    if (pid === undefined) return;
    if (fresh) {
      await this.onlineMembersInflight.get(groupId)?.catch(() => undefined);
      if (this.online?.resolvePid() !== pid) return;
    } else {
      const last = this.memberRoleReads.get(groupId);
      if (last !== undefined && Date.now() - last < ONLINE_MEMBERS_TTL_MS) return;
    }
    this.memberRoleReads.set(groupId, Date.now());
    if (this.memberRoleReads.size > 200)
      this.memberRoleReads.delete(this.memberRoleReads.keys().next().value!);
    const before = this.onlineMembersCache.get(groupId);
    await this.fetchOnlineMembers(groupId, { force: fresh, observe: false });
    const result = this.onlineMembersCache.get(groupId);
    // 历史名单回退不是本次读回。写操作也不能使用发包前已有的缓存。
    if (
      result?.pid !== pid ||
      performance.now() - result.at >= ONLINE_MEMBERS_TTL_MS ||
      (fresh && result === before) ||
      this.online?.resolvePid() !== pid
    )
      return;
    const previous = this.memberRoleSnapshots.get(groupId);
    const byUid = new Map<string, OnlineMemberRole>();
    for (const { uid, uin, permission } of result.members) {
      if (uid) byUid.set(uid, { uin, permission });
    }
    this.memberRoleSnapshots.delete(groupId);
    this.memberRoleSnapshots.set(groupId, { pid, byUid });
    if (this.memberRoleSnapshots.size > 200)
      this.memberRoleSnapshots.delete(this.memberRoleSnapshots.keys().next().value!);
    let changed = previous?.pid !== pid || previous.byUid.size !== byUid.size;
    if (!changed && previous) {
      for (const [uid, role] of byUid) {
        const old = previous.byUid.get(uid);
        if (old?.uin === role.uin && old.permission === role.permission) continue;
        changed = true;
        break;
      }
    }
    if (changed) this.onMemberRolesChanged?.(groupId);
    return result.members;
  }

  private memberRoles(groupCode: bigint) {
    const cached = this.memberRoleSnapshots.get(Number(groupCode));
    if (!cached) return undefined;
    try {
      return this.online?.resolvePid() === cached.pid ? cached.byUid : undefined;
    } catch {
      return undefined;
    }
  }

  private applyMemberRoles(groupCode: bigint, members: GroupMember[]): GroupMember[] {
    const roles = this.memberRoles(groupCode);
    return roles ? members.map((member) => this.applyMemberRole(member, roles)) : members;
  }

  private applyMemberRole(member: GroupMember, roles?: ReadonlyMap<string, OnlineMemberRole>) {
    if (member.memberFlag !== 0) return member;
    const online = roles?.get(member.uid);
    if (!online || String(online.uin) !== String(member.uin)) return member;
    const role = onlineMemberRole(online.permission);
    if (!role || role === 'owner') return member;
    const adminFlag = role === 'admin' ? 1 : 0;
    return member.adminFlag === adminFlag ? member : { ...member, adminFlag };
  }

  /**
   * 群禁言列表：优先在线 `0xFE7_3`（实时），失败 / 离线时回退本地
   * `group_member3.muteUntil`。
   *
   * 返回仍在禁言中的成员（`shutUpTime > now`），按到期时间升序。
   */
  async listMutedMembers(
    groupCode: bigint,
    options: { online?: boolean } = {},
  ): Promise<Array<{ uid: string; uin: bigint; nick: string; card: string; muteUntil: number }>> {
    const now = Math.floor(Date.now() / 1000);
    if (options.online !== false && this.online) {
      try {
        const members = await this.fetchOnlineMembers(Number(groupCode));
        return members
          .filter((m) => m.shutUpTime > now)
          .map((m) => ({
            uid: m.uid,
            uin: BigInt(m.uin),
            nick: m.nickname,
            card: m.card,
            muteUntil: m.shutUpTime,
          }))
          .sort((a, b) => a.muteUntil - b.muteUntil);
      } catch {
        // 在线拉取失败（风控 / 网络）→ 回退本地；下面统一读库。
      }
    }
    const rows = await this.session.groupMembers.listMembersInGroup(groupCode, 1000, 0);
    return rows
      .filter((m) => m.muteUntil > now)
      .map((m) => ({
        uid: m.uid,
        uin: m.uin,
        nick: m.nick,
        card: m.card,
        muteUntil: m.muteUntil,
      }))
      .sort((a, b) => a.muteUntil - b.muteUntil);
  }

  /**
   * Set the web query service (called by app context after services are assembled).
   */
  setWebQueryService(webQuery: GroupEssenceWebQuery): void {
    this.webQueryService = webQuery;
  }

  async getRelationGraph(opts?: { force?: boolean }): Promise<RelationGraphData> {
    let snapshot = await this.relationGraphSnapshot(opts);
    for (;;) {
      const data = await this.relationGraphDetails(snapshot);
      if (snapshot === this.relationGraphCache) return data;
      snapshot = await this.relationGraphSnapshot();
    }
  }

  async getRelationGraphSummary(opts?: { force?: boolean }): Promise<RelationGraphSummary> {
    const snapshot = await this.relationGraphSnapshot(opts);
    snapshot.summary ??= summarizeRelationGraph(snapshot);
    return snapshot.summary;
  }

  async getRelationGraphForRevision(revision: string): Promise<RelationGraphData | null> {
    const snapshot = await this.relationGraphSnapshot();
    if (snapshot.data.revision !== revision) return null;
    const data = await this.relationGraphDetails(snapshot);
    return snapshot === this.relationGraphCache ? data : null;
  }

  /** 同一个账号数据源内，统计与明细共用一次名册扫描。 */
  private async relationGraphSnapshot(opts?: { force?: boolean }): Promise<RelationGraphSnapshot> {
    if (!opts?.force && this.relationGraphCache) return this.relationGraphCache;
    if (this.relationGraphBuilding) return this.relationGraphBuilding;
    this.relationGraphBuilding = (async () => {
      let revision: number;
      let data: RelationGraphData;
      do {
        revision = this.memberRosterRevision;
        data = await withDatabaseWorkload('bulk', () => this.buildRelationGraph());
      } while (revision !== this.memberRosterRevision);
      const snapshot = { data: { ...data, revision: randomUUID() } };
      this.relationGraphCache = snapshot;
      return snapshot;
    })().finally(() => {
      this.relationGraphBuilding = null;
    });
    return this.relationGraphBuilding;
  }

  private relationGraphDetails(snapshot: RelationGraphSnapshot): Promise<RelationGraphData> {
    snapshot.details ??= withDatabaseWorkload('bulk', () =>
      this.addRelationGraphProfiles(snapshot.data),
    )
      .then((data) => {
        snapshot.data = data;
        return data;
      })
      .catch((error: unknown) => {
        snapshot.details = undefined;
        throw error;
      });
    return snapshot.details;
  }

  private async buildRelationGraph(): Promise<RelationGraphData> {
    const selfUin = String(this.session.context.uin ?? '');
    const excluded = new Set(EXCLUDED_UINS);
    if (selfUin) excluded.add(selfUin);

    // 1) My groups (code → name / remark / memberCount).
    // SQLite LIMIT -1 读取全部记录；统计数据不跟随前端展示数量截断。
    const groupDetails = await this.session.groupDetail.listAll(-1, 0);
    const groupMeta = new Map<string, { name: string; remark?: string; memberCount: number }>();
    for (const g of groupDetails) {
      groupMeta.set(g.groupCode.toString(), {
        name: g.groupName,
        remark: g.remark,
        memberCount: g.memberCount,
      });
    }
    // 已获取成员但尚无本地群名片的群，也必须参与交集统计。
    for (const code of (await this.memberRosterCache?.codes()) ?? []) {
      if (!groupMeta.has(code)) groupMeta.set(code, { name: code, memberCount: 0 });
    }
    const groupCodes = [...groupMeta.keys()];

    // 2) Aggregate membership by uid across every group. While scanning, also
    //    grab my own member level in each group (my record is excluded from the
    //    aggregation below, so capture it first).
    const agg = new Map<string, { uin: string; nick: string; card: string; groups: Set<string> }>();
    const myLevelByGroup = new Map<string, number>();
    for (const code of groupCodes) {
      let members: Array<{
        uid: string;
        uin: string;
        nick: string;
        card: string;
        memberLevel: number;
      }>;
      try {
        const roster = await this.memberRosterCache?.read(code);
        members =
          roster ?? (await this.session.groupMembers.listMemberBriefsInGroup(BigInt(code), -1));
        if (roster) groupMeta.get(code)!.memberCount = roster.length;
      } catch {
        continue;
      }
      for (const m of members) {
        if (!m.uid) continue;
        if (m.uin && m.uin === selfUin) myLevelByGroup.set(code, m.memberLevel);
        if (m.uin && excluded.has(m.uin)) continue;
        let info = agg.get(m.uid);
        if (!info) {
          info = { uin: m.uin, nick: m.nick, card: m.card, groups: new Set() };
          agg.set(m.uid, info);
        }
        info.groups.add(code);
        if (m.uin && !info.uin) info.uin = m.uin;
        if (m.nick && !info.nick) info.nick = m.nick;
        if (m.card && !info.card) info.card = m.card;
      }
    }

    // 3) Keep all users sharing ≥ MIN_SHARED_GROUPS, sort by shared count.
    const nodes: RelationGraphNode[] = [];
    for (const [uid, info] of agg) {
      if (info.groups.size < MIN_SHARED_GROUPS) continue;
      nodes.push({
        uid,
        uin: info.uin,
        nick: info.nick || info.card || '未知',
        card: info.card,
        groupCount: info.groups.size,
        groupCodes: [...info.groups],
        intimacy: 0,
        isFriend: false,
      });
    }
    nodes.sort((a, b) => b.groupCount - a.groupCount);

    // 4) Group list with how many returned nodes each contains.
    const sharedByGroup = new Map<string, number>();
    for (const node of nodes) {
      for (const code of node.groupCodes) {
        sharedByGroup.set(code, (sharedByGroup.get(code) ?? 0) + 1);
      }
    }
    const groups: RelationGraphGroup[] = [...sharedByGroup.entries()]
      .map(([code, sharedCount]) => ({
        code,
        name: groupMeta.get(code)?.name || code,
        remark: groupMeta.get(code)?.remark,
        memberCount: groupMeta.get(code)?.memberCount ?? 0,
        sharedCount,
        myLevel: myLevelByGroup.get(code) ?? 0,
      }))
      .sort((a, b) => b.sharedCount - a.sharedCount);

    return {
      selfUin,
      nodes,
      groups,
      scannedGroups: groupCodes.length,
      builtAt: Date.now(),
    };
  }

  private async addRelationGraphProfiles(data: RelationGraphSnapshot['data']) {
    // 明细才分批读取资料。新节点单独写入，失败重试时仍从原始关系结果出发。
    const nodes = [...data.nodes];
    const batchSize = 300;
    for (let offset = 0; offset < nodes.length; offset += batchSize) {
      const batch = nodes.slice(offset, offset + batchSize);
      const profiles = await this.session.profileInfo.profilesByUids(batch.map((node) => node.uid));
      const profileByUid = new Map(profiles.map((profile) => [profile.uid, profile]));
      for (const [index, node] of batch.entries()) {
        const profile = profileByUid.get(node.uid);
        if (!profile) continue;
        nodes[offset + index] = {
          ...node,
          intimacy: profile.intimacy || 0,
          isFriend: profile.isFriend,
          remark: profile.remark || '',
          nick: profile.nick || node.nick,
          uin: node.uin || (profile.uin ? profile.uin.toString() : ''),
        };
      }
    }
    return { ...data, nodes };
  }

  /**
   * List essence (pinned) messages for a group, newest first.
   *
   * 优先返回数据库内容，如果有在线账号实例或未过期的 cookie，会通过 Web API
   * 补充消息内容（msg_content）到结果中。数据库只存元信息（seq/random/设置者），
   * 完整消息体需要走 Web 接口获取。
   */
  async getEssenceMessages(groupCode: bigint, limit = 50, offset = 0): Promise<GroupEssence[]> {
    const rows = await this.session.groupEssence.listEssence(groupCode, limit, offset);
    if (rows.length === 0) return rows;
    const names = await this.resolveGroupDisplayNamesByUins(
      groupCode,
      rows.flatMap((row) => [
        row.senderUin > 0n ? String(row.senderUin) : '',
        row.operatorUin > 0n ? String(row.operatorUin) : '',
      ]),
    );
    if (names.size === 0) return rows;
    return rows.map((row) => ({
      ...row,
      senderNick: names.get(String(row.senderUin)) || row.senderNick,
      operatorNick: names.get(String(row.operatorUin)) || row.operatorNick,
    }));
  }

  private async profilesByUidsSafe(uids: readonly string[]) {
    const reader = this.session?.profileInfo?.profilesByUids?.bind(this.session.profileInfo);
    const byUid = new Map<string, { uin: bigint; nick: string; remark: string }>();
    if (!reader || uids.length === 0) return byUid;
    const unique = [...new Set(uids.filter(Boolean))];
    for (let offset = 0; offset < unique.length; offset += 200) {
      const rows = await reader(unique.slice(offset, offset + 200)).catch(() => []);
      for (const row of rows) byUid.set(row.uid, row);
    }
    return byUid;
  }

  private async resolveGroupDisplayNamesByUids(groupCode: bigint, uids: readonly string[]) {
    const names = new Map<string, string>();
    const uins = new Map<string, string>();
    const unique = [...new Set(uids.filter(Boolean))];
    if (unique.length === 0) return { names, uins };
    const members = new Map<string, GroupMember>();
    const memberRows =
      (await this.session?.groupMembers?.getMembersByUids?.(groupCode, unique).catch(() => [])) ??
      [];
    for (const m of memberRows) members.set(m.uid, m);
    const needProfile = unique.filter((uid) => {
      const m = members.get(uid);
      return !m?.card?.trim() || !(m.uin > 0n);
    });
    const profiles = await this.profilesByUidsSafe(needProfile);
    for (const uid of unique) {
      const m = members.get(uid);
      const p = profiles.get(uid);
      const uin = m && m.uin > 0n ? String(m.uin) : p && p.uin > 0n ? String(p.uin) : '';
      if (uin) uins.set(uid, uin);
      const name = m?.card?.trim() || p?.remark?.trim() || m?.nick?.trim() || p?.nick?.trim() || '';
      if (name) names.set(uid, name);
    }
    return { names, uins };
  }

  private async resolveGroupDisplayNamesByUins(groupCode: bigint, rawUins: readonly string[]) {
    const names = new Map<string, string>();
    const unique = [...new Set(rawUins.filter((u) => /^[1-9]\d{4,19}$/.test(u)))];
    if (unique.length === 0 || (!this.session?.groupMembers && !this.session?.profileInfo)) {
      return names;
    }
    const memberByUin = new Map<string, GroupMember>();
    const readByUins = this.session?.groupMembers?.getMembersByUins?.bind(
      this.session.groupMembers,
    );
    if (readByUins) {
      for (let offset = 0; offset < unique.length; offset += 200) {
        const chunk = unique.slice(offset, offset + 200).map((u) => BigInt(u));
        const rows = await readByUins(groupCode, chunk).catch(() => []);
        for (const m of rows) {
          if (m.uin > 0n) memberByUin.set(String(m.uin), m);
        }
      }
    }
    const needProfile = unique.filter((uin) => !memberByUin.get(uin)?.card?.trim());
    const uidByUin = new Map<string, string>();
    for (const uin of needProfile) {
      const uid = memberByUin.get(uin)?.uid || this.session?.uidMap?.uidByUin?.(BigInt(uin)) || '';
      if (uid) uidByUin.set(uin, uid);
    }
    const profilesByUid = await this.profilesByUidsSafe([...uidByUin.values()]);
    const profileByUin = new Map<string, { nick: string; remark: string }>();
    for (const [uin, uid] of uidByUin) {
      const p = profilesByUid.get(uid);
      if (p) profileByUin.set(uin, p);
    }
    const readProfileByUin = this.session?.profileInfo?.getProfileByUin?.bind(
      this.session.profileInfo,
    );
    if (readProfileByUin) {
      const unresolved = needProfile.filter((uin) => !profileByUin.has(uin));
      if (unresolved.length > 0) {
        const lookedUp = await Promise.all(
          unresolved.map(
            async (uin) => [uin, await readProfileByUin(BigInt(uin)).catch(() => null)] as const,
          ),
        );
        for (const [uin, p] of lookedUp) {
          if (p) profileByUin.set(uin, p);
        }
      }
    }
    for (const uin of unique) {
      const m = memberByUin.get(uin);
      const p = profileByUin.get(uin);
      const name = m?.card?.trim() || p?.remark?.trim() || m?.nick?.trim() || p?.nick?.trim() || '';
      if (name) names.set(uin, name);
    }
    return names;
  }

  /**
   * 取某个群全部当前为精华的消息 seq（仅查本地数据库 group_essence 表，不联网）。
   * 用于聊天窗口给消息打「精华」角标。
   */
  async getEssenceSeqs(groupCode: bigint): Promise<number[]> {
    return this.session.groupEssence.listEssenceSeqs(groupCode);
  }

  /**
   * 从 Web API 获取群精华消息的完整内容（包含消息体）。
   * 需要有效的 Web 凭证（在线账号或未过期 cookie）。
   *
   * 返回的消息包含 msg_content（消息元素）、发送者昵称、设置者昵称等详细信息，
   * 可用于补充数据库中的基础记录。
   */
  async getEssenceMessagesWithContent(
    groupCode: string,
    pageStart = 0,
    pageLimit = 50,
  ): Promise<GroupEssenceContentView[]> {
    return (await this.getEssencePageWithContent(groupCode, pageStart, pageLimit)).messages;
  }

  async getEssencePageWithContent(
    groupCode: string,
    pageStart = 0,
    pageLimit = 50,
  ): Promise<{ messages: GroupEssenceContentView[]; complete: boolean }> {
    const page = await this.readOnlineEssencePage(groupCode, pageStart, pageLimit);
    const names =
      /^[1-9]\d{0,19}$/.test(groupCode) && page.messages.length > 0
        ? await this.resolveGroupDisplayNamesByUins(
            BigInt(groupCode),
            page.messages.flatMap((msg: unknown) => {
              const m = msg as Record<string, unknown>;
              return [String(m.sender_uin ?? ''), String(m.add_digest_uin ?? '')];
            }),
          )
        : new Map<string, string>();
    return {
      complete: page.complete,
      messages: page.messages.map((msg: unknown) => {
        const m = msg as Record<string, unknown>;
        const senderUin = m.sender_uin as string;
        const operatorUin = m.add_digest_uin as string;
        return {
          msgSeq: m.msg_seq as number,
          msgRandom: m.msg_random as number,
          senderUin,
          senderNick: names.get(String(senderUin ?? '')) || (m.sender_nick as string),
          senderTime: m.sender_time as number,
          operatorUin,
          operatorNick: names.get(String(operatorUin ?? '')) || (m.add_digest_nick as string),
          operatorTime: m.add_digest_time as number,
          content: (m.msg_content as Array<Record<string, unknown>>).map((c) => ({
            type: c.msg_type as number,
            text: c.text as string | undefined,
            imageUrl: c.image_url as string | undefined,
            faceIndex: c.face_index as number | undefined,
            fileName: c.file_name as string | undefined,
            fileBusId: c.file_bus_id as number | string | undefined,
            fileId: c.file_id as string | undefined,
            fileThumbnailUrl: c.file_thumbnail_url as string | undefined,
            fileSize: c.file_size as number | string | undefined,
          })),
          canRemove: m.can_be_removed as boolean,
        };
      }),
    };
  }

  async getEssencePageSequences(groupCode: string, pageStart = 0, pageLimit = 50) {
    const page = await this.readOnlineEssencePage(groupCode, pageStart, pageLimit);
    return {
      complete: page.complete,
      sequences: page.messages.map((msg) => String((msg as { msg_seq: number }).msg_seq)),
    };
  }

  private async readOnlineEssencePage(groupCode: string, pageStart: number, pageLimit: number) {
    if (!this.webQueryService) throw new Error('在线群精华查询不可用');
    return this.webQueryService.getGroupEssencePage
      ? this.webQueryService.getGroupEssencePage(groupCode, pageStart, pageLimit)
      : {
          messages: await this.webQueryService.getGroupEssence(groupCode, pageStart, pageLimit),
          complete: false,
        };
  }

  /**
   * Get member level definitions for a group.
   */
  async getMemberLevelInfo(groupCode: bigint): Promise<GroupMemberLevelInfo | null> {
    return this.session.memberLevelInfo.getLevelInfo(groupCode);
  }

  /**
   * Get detailed metadata for a single group.
   */
  async getGroupDetail(groupCode: bigint): Promise<GroupDetail | null> {
    return this.session.groupDetail.getDetail(groupCode);
  }

  /**
   * Get extended metadata (活跃度/幸运字符/群主uin等) for a single group.
   */
  async getGroupExt(groupCode: bigint): Promise<GroupExt | null> {
    const result = await this.session.groupExt.getExt(groupCode);
    if (result)
      await this.contactMetrics?.record(`group:${groupCode}`, {
        activityScore: result.activityScore,
      });
    return result;
  }

  /**
   * List all groups with detailed metadata.
   */
  async listGroupDirectory(groupCode?: bigint) {
    const rows = await this.session.groupDetail.listDirectory(groupCode);
    if (!this.session.selfUid) return rows;
    return rows.map((row) => {
      if (row.role === 'owner') return row;
      const self = this.memberRoles(BigInt(row.groupCode))?.get(this.session.selfUid);
      if (!self || String(self.uin) !== this.session.context.uin) return row;
      return { ...row, role: onlineMemberRole(self.permission) ?? row.role };
    });
  }

  private async operationState(
    groupId: string | number,
    refresh: boolean,
  ): Promise<GroupOperationInfo | null> {
    if (!this.online) return null;
    let pid: number;
    try {
      pid = this.online.resolvePid();
    } catch {
      return null;
    }
    const key = String(groupId);
    const cached = this.operationStates.get(key);
    if (!refresh && cached?.pid === pid && Date.now() < cached.expiresAt) return cached.value;
    const readKey = `${pid}:${key}`;
    const previous = this.operationReads.get(readKey);
    if (previous) return previous;
    const task = GetGroupOperationInfo.invoke(this.online.nt, pid, { groupId: Number(groupId) })
      .then((value) => ({ ok: true as const, value }))
      .catch(() => ({ ok: false as const, value: null }))
      .then(({ ok, value }) => {
        this.operationGuard?.();
        if (this.online!.resolvePid() !== pid) throw new Error('QQ 运行时已切换');
        const now = Date.now();
        const priorFailures = cached?.pid === pid ? cached.failures : 0;
        const failures = ok ? 0 : priorFailures + 1;
        const ttlMs = ok ? 15_000 : Math.min(300_000, 30_000 * 2 ** (failures - 1));
        this.operationStates.set(key, { pid, value, at: now, failures, expiresAt: now + ttlMs });
        if (this.operationStates.size > 64)
          this.operationStates.delete(this.operationStates.keys().next().value!);
        return value;
      })
      .finally(() => this.operationReads.delete(readKey));
    this.operationReads.set(readKey, task);
    return task;
  }

  async adminPermissions(groupId: number, userId: number) {
    this.operationGuard?.();
    const online = this.online;
    if (!online) throw new Error('需要 QQ 在线能力才能读取管理员权限');
    const pid = online.resolvePid();
    const permissions = await GetAdminPermissions.invoke(online.nt, pid, { groupId, userId });
    this.operationGuard?.();
    if (online.resolvePid() !== pid) throw new Error('QQ 运行时已切换');
    return permissions;
  }

  private ownAdminPermissionCache = new Map<
    number,
    { pid: number; at: number; value: Awaited<ReturnType<GroupInfoService['adminPermissions']>> }
  >();

  async ownAdminRestrictions(
    groupId: number,
    role: QQGroupPermissionContext['role'],
    fresh = false,
  ) {
    const userId = Number(this.session.context.uin);
    if (role !== 'admin' || !Number.isSafeInteger(userId) || userId <= 0) return {};
    let pid: number | undefined;
    try {
      pid = this.online?.resolvePid();
    } catch {
      return {};
    }
    const cached = this.ownAdminPermissionCache.get(groupId);
    const permissions =
      !fresh && cached && cached.pid === pid && Date.now() - cached.at < 60_000
        ? cached.value
        : await this.adminPermissions(groupId, userId).catch(() => null);
    if (permissions && pid !== undefined && permissions !== cached?.value) {
      this.ownAdminPermissionCache.set(groupId, { pid, at: Date.now(), value: permissions });
      if (this.ownAdminPermissionCache.size > 64)
        this.ownAdminPermissionCache.delete(this.ownAdminPermissionCache.keys().next().value!);
    }
    this.operationGuard?.();
    return {
      recallAllowed: permissions?.recallMemberMessage ?? null,
      adminKickAllowed: permissions?.kickMember ?? null,
    };
  }

  async operationContext(
    groupId: string | number,
    targetUid?: string,
    refresh = false,
  ): Promise<QQGroupPermissionContext & { joined: boolean }> {
    this.operationGuard?.();
    const code = String(groupId);
    const numericCode = BigInt(code);
    const isSelf = qqResourceOwnedBy(targetUid, {
      uid: this.session.selfUid,
      uin: this.session.context.uin,
    });
    const [directory, detail, member, state] = await Promise.all([
      this.listGroupDirectory(numericCode),
      targetUid && !isSelf ? this.getGroupDetail(numericCode) : null,
      targetUid && !isSelf ? this.getMemberInfo(numericCode, targetUid) : null,
      this.operationState(groupId, refresh),
    ]);
    const entry = directory.find((row) => row.groupCode === code);
    this.operationGuard?.();
    return {
      ...state,
      joined: Boolean(entry),
      role: entry?.role ?? null,
      isSelf,
      targetRole:
        targetUid && detail?.ownerUid === targetUid
          ? 'owner'
          : member && !member.memberFlag
            ? member.adminFlag > 0
              ? 'admin'
              : 'member'
            : null,
    };
  }

  async essenceOperationPermission(
    groupId: string | number,
    sequence: number,
  ): Promise<{ canRemove?: boolean; isSelf?: boolean }> {
    this.operationGuard?.();
    if (!this.webQueryService) return {};
    // digest_list 每页最多接受 50 条；超过上限会返回 10001（param error）。
    for (let page = 0; page < 20; page++) {
      const pageResult = this.webQueryService.getGroupEssencePage
        ? await this.webQueryService.getGroupEssencePage(String(groupId), page, 50)
        : {
            messages: await this.webQueryService.getGroupEssence(String(groupId), page, 50),
            complete: false,
          };
      const result = pageResult.messages;
      this.operationGuard?.();
      const row = result.find(
        (value) =>
          value &&
          typeof value === 'object' &&
          'msg_seq' in value &&
          Number(value.msg_seq) === sequence,
      );
      if (
        row &&
        typeof row === 'object' &&
        'can_be_removed' in row &&
        typeof row.can_be_removed === 'boolean'
      )
        return {
          canRemove: row.can_be_removed,
          isSelf:
            'sender_uin' in row &&
            qqResourceOwnedBy(String(row.sender_uin), {
              uin: this.session.context.uin,
              uid: this.session.selfUid,
            }),
        };
      if (pageResult.complete || result.length === 0) break;
    }
    return {};
  }

  async assertCanSend(groupId: number, uploadFile: boolean): Promise<void> {
    const key = String(groupId);
    const cached = this.operationStates.get(key);
    let context = await this.operationContext(groupId);
    const allowed = (state: QQGroupPermissionContext) =>
      groupPermission('speak', state) && (!uploadFile || groupPermission('fileUpload', state));
    if (cached?.value && this.operationStates.get(key) === cached && !allowed(context))
      context = await this.operationContext(groupId, undefined, true);
    if (!groupPermission('speak', context))
      throw new Error('当前账号在此群被禁言，暂时无法发送消息');
    if (uploadFile && !groupPermission('fileUpload', context))
      throw new Error('此群不允许当前成员上传文件');
    this.operationGuard?.();
  }

  /** 读取当前账号及目标，不接受调用者传入的角色作为写入依据。 */
  async assertOperation(
    action: QQGroupOperation,
    groupId: string | number,
    targetUid?: string,
    sequence?: number,
    random?: number,
  ): Promise<void> {
    this.operationGuard?.();
    let uid = targetUid;
    if (sequence !== undefined && (action === 'recall' || action === 'essenceRemove')) {
      const rows = await this.session.groupMsgs.listBySeqsInPartition(String(groupId), [
        BigInt(sequence),
      ]);
      const candidates = rows.filter(
        (row) =>
          row.msgType !== BigInt(MsgType.GRAY_TIP) &&
          !(row.msgType === 1n && row.subType === 1n) &&
          (!row.elements?.length || row.elements.some((el) => !isGrayTip(el))) &&
          (!random ||
            (row.msgRandom !== undefined && BigInt.asUintN(32, row.msgRandom) === BigInt(random))),
      );
      const row = candidates.length === 1 ? candidates[0] : undefined;
      uid = undefined;
      if (row)
        uid =
          (isSenderUid(row.senderUid) ? row.senderUid : undefined) ??
          (String(row.senderUin) === String(this.session.context.uin)
            ? this.session.selfUid
            : undefined);
    }
    const context = await this.operationContext(groupId, uid, true);
    if (action === 'recall' && context.isSelf) return;
    if (action === 'recall' || action === 'kick' || action === 'kickReject')
      Object.assign(context, await this.ownAdminRestrictions(Number(groupId), context.role, true));
    if (action === 'essenceRemove' && sequence !== undefined)
      Object.assign(context, await this.essenceOperationPermission(groupId, sequence));
    this.operationGuard?.();
    if (!groupPermission(action, context))
      throw new Error('当前账号无权执行此群操作，或目标身份尚未确认');
  }

  async listAllGroups(limit = 100, offset = 0, groupCodes?: bigint[]): Promise<GroupDetail[]> {
    return groupCodes
      ? this.session.groupDetail.detailsByGroupCodes(groupCodes)
      : this.session.groupDetail.listAll(limit, offset);
  }

  async searchGroupIdentities(keyword: string) {
    return this.session.groupDetail.searchIdentities(keyword);
  }

  async listExportGroups() {
    const groups = new Map<string, { groupCode: string; groupName: string; memberCount: number }>();
    for (let offset = 0; ; offset += 1000) {
      const page = await this.listAllGroups(1000, offset);
      for (const group of page)
        groups.set(group.groupCode.toString(), {
          groupCode: group.groupCode.toString(),
          groupName: group.groupName || group.remark,
          memberCount: group.memberCount,
        });
      if (page.length < 1000) break;
    }
    return [...groups.values()];
  }

  async listAnalysisGroups() {
    const [directory, current, codes, lastTimes, cached] = await Promise.all([
      this.listExportGroups(),
      this.listGroupDirectory(),
      this.session.groupMsgs.listGroupCodes(),
      // 排序口径与导出页一致：最近有消息的群在前，从没聊过的按名字排。
      this.session.groupMsgs.lastSendTimes().catch(() => new Map<string, number>()),
      this.analysis.cachedConversations(),
    ]);
    for (const row of cached) {
      if (row.kind !== 'group') continue;
      if (!codes.includes(row.conv)) codes.push(row.conv);
      lastTimes.set(row.conv, Math.max(lastTimes.get(row.conv) ?? 0, row.lastMessageTime));
    }
    const groups = new Map(
      codes.map((groupCode) => [
        groupCode,
        {
          groupCode,
          groupName: groupCode,
          memberCount: 0,
          source: 'messages' as 'directory' | 'messages',
        },
      ]),
    );
    for (const row of current)
      groups.set(row.groupCode, {
        groupCode: row.groupCode,
        groupName: row.groupCode,
        memberCount: row.memberCount,
        source: 'directory',
      });
    for (const row of directory)
      groups.set(row.groupCode, {
        ...row,
        groupName: row.groupName || row.groupCode,
        source: 'directory',
      });
    return [...groups.values()]
      .map((row) => ({ ...row, lastMessageTime: lastTimes.get(row.groupCode) ?? 0 }))
      .sort(
        (a, b) =>
          b.lastMessageTime - a.lastMessageTime ||
          (a.groupName || a.groupCode).localeCompare(b.groupName || b.groupCode, 'zh-Hans-CN'),
      );
  }

  async listAnalysisMembers(groupCode: bigint) {
    const [directory, senders] = await Promise.all([
      this.session.groupMembers.listAnalysisMembers(groupCode),
      this.session.groupMsgs.listSenderIdentities(String(groupCode)),
    ]);
    for (const row of await this.analysis.cachedMessages('group', String(groupCode))) {
      const uid = isSenderUid(row.senderUid) ? row.senderUid : '';
      const uin = /^[1-9]\d*$/.test(row.senderUin) ? row.senderUin : '';
      if (uid || uin) senders.push({ uid, uin });
    }
    const members = new Map<
      string,
      { id: string; uid: string; uin: string; name: string; source: 'directory' | 'messages' }
    >();
    const uidByUin = new Map<string, string>();
    const uinsByUid = new Map<string, Set<string>>();
    const ambiguousUins = new Set<string>();
    for (const row of [...directory, ...senders]) {
      if (!row.uid || !row.uin) continue;
      const uins = uinsByUid.get(row.uid) ?? new Set<string>();
      uins.add(row.uin);
      uinsByUid.set(row.uid, uins);
      const known = uidByUin.get(row.uin);
      if (known && known !== row.uid) ambiguousUins.add(row.uin);
      uidByUin.set(row.uin, row.uid);
    }
    for (const [uin, uid] of uidByUin)
      if (ambiguousUins.has(uin) || (uinsByUid.get(uid)?.size ?? 0) > 1) uidByUin.delete(uin);
    for (const row of senders) {
      const uid = row.uid || uidByUin.get(row.uin) || '';
      const id = uid ? `uid:${uid}` : `uin:${row.uin}`;
      members.set(id, {
        id,
        uid,
        uin: row.uin || members.get(id)?.uin || '',
        name: '',
        source: 'messages',
      });
    }
    for (const row of directory) {
      if (!row.uid && !row.uin) continue;
      const uid = row.uid || uidByUin.get(row.uin) || '';
      const id = uid ? `uid:${uid}` : `uin:${row.uin}`;
      members.set(id, {
        id,
        uid,
        uin: row.uin || members.get(id)?.uin || '',
        name: row.card || row.nick,
        source: 'directory',
      });
    }
    return [...members.values()].map((row) => ({
      ...row,
      uin:
        row.uid && (ambiguousUins.has(row.uin) || (uinsByUid.get(row.uid)?.size ?? 0) > 1)
          ? ''
          : row.uin,
      name: row.name || row.uin || row.uid,
    }));
  }

  async listExportMembers(groupCode: bigint) {
    const members = new Map<
      string,
      { uid: string; uin: string; name: string; categoryId: number }
    >();
    let joinedAt: number | undefined;
    for (let offset = 0; ; offset += 300) {
      const page = await this.listMembersInGroup(groupCode, 300, offset);
      const profiles = await this.profilesByUidsSafe(
        page.filter((member) => !member.card.trim()).map((member) => member.uid),
      );
      for (const member of page) {
        const profile = profiles.get(member.uid);
        members.set(member.uid, {
          uid: member.uid,
          uin: member.uin.toString(),
          name:
            member.card.trim() ||
            profile?.remark?.trim() ||
            member.nick.trim() ||
            profile?.nick?.trim() ||
            (member.uin > 0n ? member.uin.toString() : member.uid),
          categoryId: 0,
        });
        if (
          this.contactMetrics &&
          member.joinTime > 1 &&
          (member.uid
            ? member.uid === this.session.selfUid
            : String(member.uin) === this.session.context.uin)
        )
          joinedAt = member.joinTime;
      }
      if (page.length < 300) break;
    }
    const metrics = this.contactMetrics;
    if (joinedAt !== undefined && metrics) {
      const key = `group:${groupCode}`;
      if ((await metrics.row(key)).joinedAt?.value === undefined)
        await metrics.record(key, { joinedAt });
    }
    return [...members.values()];
  }

  /**
   * List ext metadata for all groups (活跃度排行等场景).
   */
  async listAllGroupsExt(
    limit = 500,
    offset = 0,
    groupCodes?: readonly string[],
  ): Promise<GroupExt[]> {
    const rows = await this.session.groupExt.listAll(limit, offset, groupCodes);
    // 定向刷新任务会记录本次观察时间，日常读取只登记值的变化。
    if (!groupCodes)
      for (const row of rows)
        await this.contactMetrics?.recordIfChanged(`group:${row.groupCode}`, {
          activityScore: row.activityScore,
        });
    return rows;
  }

  /**
   * 群待办（本地缓存 `group_todo_top_banner`）。
   *
   * 表里只有横幅摘要，正文靠 `(msgSeq, msgRandom)` 回 `group_msg_table` 取原消息的
   * 完整 element —— 所以图片、文件、链接、@ 这些都按聊天里的同一套 `RenderElement`
   * 给出来，前端直接复用消息渲染。备份里没有那条消息（例如只导出了群信息）时
   * `elements` 为空、`messageFound = false`，横幅摘要仍然可用。
   *
   * 表不存在（账号从没用过群待办）时返回 `[]`，不报错。
   *
   * @param groupCode 只取某个群；省略则取全部群的当前待办。
   */
  async getGroupTodos(groupCode?: bigint): Promise<GroupTodoView[]> {
    const todos =
      groupCode === undefined
        ? await this.session.groupTodos.listAll()
        : [await this.session.groupTodos.getForGroup(groupCode)].filter(
            (todo): todo is GroupTodo => todo !== null,
          );
    return Promise.all(todos.map((todo) => this.withTodoMessage(todo)));
  }

  /**
   * 给一条待办补上原消息的 element（按群分区查，走 (40027,40003) 索引）。
   *
   * 命中规则，按可信度从高到低：
   *   1. 同 seq 里 `random` 完全一致的（绝大多数情况，msgId 就是 `seq_random`）；
   *   2. 同 seq 只有一行；
   *   3. 同 seq 多行时，挑第一行**不是灰条**的（灰条只是「设置了群待办」的提示）。
   *
   * 命中的是灰条（例如原消息已被撤回 / 备份里缺那一段）时不算找到 ——
   * `messageFound = false`，前端退回只画横幅摘要（`text`）。
   */
  private async withTodoMessage(todo: GroupTodo): Promise<GroupTodoView> {
    const base: GroupTodoView = {
      ...todo,
      elements: [],
      senderUid: '',
      sendTime: 0,
      messageFound: false,
    };
    if (todo.msgSeq <= 0n) return base;
    let rows: Awaited<ReturnType<typeof this.session.groupMsgs.listBySeqsInPartition>>;
    try {
      rows = await this.session.groupMsgs.listBySeqsInPartition(todo.groupCode, [todo.msgSeq]);
    } catch {
      return base;
    }
    const exact = rows.find((row) => todo.msgRandom > 0n && row.msgRandom === todo.msgRandom);
    const hit =
      exact ??
      (rows.length === 1 ? rows[0] : rows.find((row) => row.elements.some((el) => !isGrayTip(el))));
    if (!hit) return base;

    const content = hit.elements.filter((el) => !isGrayTip(el));
    if (content.length === 0) return base;
    return {
      ...base,
      elements: toRenderElements(content),
      senderUid: hit.senderUid,
      sendTime: Number(hit.sendTime),
      messageFound: true,
    };
  }

  /**
   * List announcements for a group.
   */
  async getGroupBulletins(groupCode: bigint, limit = 50, offset = 0): Promise<GroupBulletin[]> {
    return this.session.groupBulletins.listBulletins(groupCode, limit, offset);
  }

  /**
   * List all members of a group (active only).
   */
  async listMembersInGroup(groupCode: bigint, limit = 100, offset = 0): Promise<GroupMember[]> {
    return this.applyMemberRoles(
      groupCode,
      await this.session.groupMembers.listMembersInGroup(groupCode, limit, offset),
    );
  }

  /**
   * List a group's **已退群** members (64016 = 1). Backs the chat page's
   * 「已退群成员」list; newest join first. See {@link listMembersInGroup}
   * for the active-only counterpart.
   */
  async listLeftMembersInGroup(groupCode: bigint, limit = 100, offset = 0): Promise<GroupMember[]> {
    return this.session.groupMembers.listLeftMembersInGroup(groupCode, limit, offset);
  }

  /**
   * List a group's members ordered by member level (高→低). Single paginated
   * query — used by the "群成员等级排行" lightbox, which infinite-scrolls.
   */
  async listMembersByLevel(groupCode: bigint, limit = 100, offset = 0): Promise<GroupMember[]> {
    return this.applyMemberRoles(
      groupCode,
      await this.session.groupMembers.listMembersByLevel(groupCode, limit, offset),
    );
  }

  /**
   * Get info for a specific member in a group.
   */
  async getMemberInfo(groupCode: bigint, uid: string): Promise<GroupMember | null> {
    const member = await this.session.groupMembers.getMember(groupCode, uid);
    return member ? this.applyMemberRole(member, this.memberRoles(groupCode)) : null;
  }

  /**
   * Batch-fetch members by uid (single query). Used to resolve message senders
   * that are not in the loaded member page.
   */
  async getMembersByUids(groupCode: bigint, uids: string[]): Promise<GroupMember[]> {
    return this.applyMemberRoles(
      groupCode,
      await this.session.groupMembers.getMembersByUids(groupCode, uids),
    );
  }

  /**
   * Batch-fetch members by uin (QQ number). Used for group-receipt payer lookup.
   */
  async getMembersByUins(groupCode: bigint, uins: bigint[]): Promise<GroupMember[]> {
    return this.applyMemberRoles(
      groupCode,
      await this.session.groupMembers.getMembersByUins(groupCode, uins),
    );
  }

  /** 仅用于消息展示。原库中仍存在的资料优先，历史行不进入当前群成员名单。 */
  async fillMessageMemberHistory(
    groupCode: bigint,
    local: GroupMember[],
    identities: string[],
    byUin: boolean,
  ): Promise<GroupMember[]> {
    const history = this.contactHistory;
    if (!history) return local;
    const known = new Set(local.map((member) => (byUin ? String(member.uin) : member.uid)));
    const missing = identities.filter((identity) => !known.has(identity));
    if (!missing.length) return local;
    const values = await history
      .groupMembersByIdentity(String(groupCode), missing, byUin)
      .catch(() => []);
    const recovered = values.flatMap((value): GroupMember[] => {
      if (!value || typeof value !== 'object') return [];
      const row = value as Record<string, unknown>;
      if (typeof row.uid !== 'string' || !/^u_[\w-]+$/.test(row.uid)) return [];
      const uin = String(row.uin ?? '');
      if (!/^[1-9]\d*$/.test(uin)) return [];
      const number = (input: unknown) =>
        typeof input === 'number' && Number.isFinite(input) ? input : 0;
      const text = (input: unknown) => (typeof input === 'string' ? input : '');
      return [
        {
          groupCode,
          uid: row.uid,
          uin: BigInt(uin),
          card: text(row.card),
          nick: text(row.nick ?? row.nickname),
          joinTime: number(row.joinTime),
          lastSpeakTime: number(row.lastSpeakTime ?? row.lastSentTime),
          muteUntil: 0,
          adminFlag: row.adminFlag === 1 || row.permission === 1 || row.permission === 2 ? 1 : 0,
          memberFlag: 1,
          titleDisplay:
            typeof row.titleDisplay === 'number' && Number.isFinite(row.titleDisplay)
              ? row.titleDisplay
              : null,
          customTitle: text(row.customTitle ?? row.specialTitle),
          memberLevel: number(row.memberLevel ?? row.level),
        },
      ];
    });
    return recovered.length ? local.concat(recovered) : local;
  }

  /**
   * Search one group's members by group card / nick / uin, paged. Lets the chat
   * page's 群资料面板 search the whole group instead of only the member pages it
   * has already paged in.
   */
  async searchMembersInGroup(
    groupCode: bigint,
    keyword: string,
    limit?: number,
    offset?: number,
  ): Promise<{ items: GroupMember[]; total: number }> {
    const result = await this.session.groupMembers.searchMembersInGroup(
      groupCode,
      keyword,
      limit,
      offset,
    );
    return { ...result, items: this.applyMemberRoles(groupCode, result.items) };
  }

  /**
   * List all groups a user belongs to.
   */
  async listUserGroups(
    uid: string,
    limit: number | 'all' = 100,
    offset = 0,
  ): Promise<GroupMember[]> {
    return this.session.groupMembers.listUserGroups(uid, limit, offset);
  }

  /**
   * List all group notifications (both normal and doubt).
   */
  async listGroupNotifies(limit = 100, offset = 0): Promise<GroupNotify[]> {
    return this.groupNotifyService.listAllNotifications(limit, offset);
  }

  async getGroupMessageRanking(
    groupCode: bigint,
    limit = 20,
    startTime?: number,
    endTime?: number,
  ): Promise<GroupMessageRankingItem[]> {
    const counts = new Map<string, number>(); // uid → count
    const uins = new Map<string, string>(); // uid → uin

    for await (const msg of this.analysis.messages('group', String(groupCode), {
      startTime,
      endTime,
    })) {
      const uid = msg.senderUid || '';
      // 删除/撤回占位行会把 40020 写成群号，不能当发言人统计。
      if (!isSenderUid(uid)) continue;
      counts.set(uid, (counts.get(uid) ?? 0) + 1);
      if (!uins.has(uid) && msg.senderUin > 0n) {
        uins.set(uid, String(msg.senderUin));
      }
    }

    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);

    // Batch-resolve display names
    const uids = sorted.map(([uid]) => uid);
    const { names: memberMap, uins: resolvedUins } = await this.resolveGroupDisplayNamesByUids(
      groupCode,
      uids,
    );

    return sorted.map(([uid, messageCount]) => ({
      uid,
      uin: uins.get(uid) || resolvedUins.get(uid) || '',
      displayName: memberMap.get(uid) || uins.get(uid) || resolvedUins.get(uid) || uid,
      messageCount,
    }));
  }

  async getGroupActiveHours(
    groupCode: bigint,
    startTime?: number,
    endTime?: number,
  ): Promise<Record<number, number>> {
    const hourly: Record<number, number> = {};
    for (let i = 0; i < 24; i++) hourly[i] = 0;

    for await (const msg of this.analysis.messages('group', String(groupCode), {
      startTime,
      endTime,
    })) {
      const sendTime = Number(msg.sendTime);
      const date = analyticsDayParts(sendTime);
      if (date) {
        hourly[date.hour] = (hourly[date.hour] ?? 0) + 1;
      }
    }
    return hourly;
  }

  async getGroupMemberAnalytics(
    groupCode: bigint,
    memberUid: string,
    startTime?: number,
    endTime?: number,
    memberUin?: string,
    messageIds?: string[],
  ): Promise<GroupMemberAnalytics> {
    if (!memberUid && !memberUin) throw new Error('成员身份不能为空。');
    if (memberUin && !/^[1-9]\d*$/.test(memberUin)) throw new Error('成员 QQ 号无效。');
    const stats = {
      totalMessages: 0,
      textMessages: 0,
      imageMessages: 0,
      voiceMessages: 0,
      videoMessages: 0,
      emojiMessages: 0,
      otherMessages: 0,
      firstMessageTime: null as number | null,
      lastMessageTime: null as number | null,
      activeDays: 0,
    };

    const hourly: Record<number, number> = {};
    for (let i = 0; i < 24; i++) hourly[i] = 0;
    const dailySet = new Set<string>();
    const phraseCounts = new Map<string, number>();
    const emojiCounts = new Map<string, { faceId: number; faceText: string; count: number }>();

    for await (const msg of this.analysis.messages('group', String(groupCode), {
      startTime,
      endTime,
      messageIds,
      sender: memberUid,
      senderUin: memberUin,
    })) {
      if (
        !(memberUid && msg.senderUid === memberUid) &&
        !(memberUin && String(msg.senderUin) === memberUin)
      )
        continue;

      const sendTime = Number(msg.sendTime);
      stats.totalMessages++;

      // Classify by element kind
      let hasText = false;
      let hasImage = false;
      let hasVoice = false;
      let hasVideo = false;
      let hasEmoji = false;

      for (const el of msg.elements) {
        switch (el.kind) {
          case 'text':
            hasText = true;
            // 分词统计高频词（常用语），跳过 @ 提及（见 'at' 分支）。
            if (el.textContent) {
              for (const word of segmentWords(String(el.textContent))) {
                phraseCounts.set(word, (phraseCounts.get(word) ?? 0) + 1);
              }
            }
            break;
          case 'at':
            // @某人 仍算一条文本消息，但其文本不计入常用语。
            hasText = true;
            break;
          case 'pic':
            hasImage = true;
            break;
          case 'ptt':
            hasVoice = true;
            break;
          case 'video':
            hasVideo = true;
            break;
          case 'face': {
            hasEmoji = true;
            const faceId = Number(el.faceId);
            if (Number.isFinite(faceId)) {
              const key = String(faceId);
              const prev = emojiCounts.get(key);
              emojiCounts.set(key, {
                faceId,
                faceText: el.faceText ? String(el.faceText) : (prev?.faceText ?? ''),
                count: (prev?.count ?? 0) + 1,
              });
            }
            break;
          }
          case 'mface':
          case 'emojiBounce':
            hasEmoji = true;
            break;
        }
      }

      if (hasText) stats.textMessages++;
      if (hasImage) stats.imageMessages++;
      if (hasVoice) stats.voiceMessages++;
      if (hasVideo) stats.videoMessages++;
      if (hasEmoji) stats.emojiMessages++;
      if (!hasText && !hasImage && !hasVoice && !hasVideo && !hasEmoji) {
        stats.otherMessages++;
      }

      const date = analyticsDayParts(sendTime);
      if (date) {
        if (stats.firstMessageTime === null || sendTime < stats.firstMessageTime) {
          stats.firstMessageTime = sendTime;
        }
        if (stats.lastMessageTime === null || sendTime > stats.lastMessageTime) {
          stats.lastMessageTime = sendTime;
        }
        const hour = date.hour;
        hourly[hour] = (hourly[hour] ?? 0) + 1;
        dailySet.add(date.day);
      }
    }

    stats.activeDays = dailySet.size;

    const commonPhrases = [...phraseCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([phrase, count]) => ({ phrase, count }));

    const commonEmojis = [...emojiCounts.values()].sort((a, b) => b.count - a.count).slice(0, 12);

    return {
      statistics: stats,
      timeDistribution: hourly,
      commonPhrases,
      commonEmojis,
    };
  }

  /**
   * Per-day message counts for a group, oldest day first. Backs the
   * GitHub-style contribution heatmap (绿墙) on the active-hours page.
   */
  async getGroupDailyActivity(
    groupCode: bigint,
    startTime?: number,
    endTime?: number,
  ): Promise<GroupDailyActivityItem[]> {
    const daily = new Map<string, number>();

    for await (const msg of this.analysis.messages('group', String(groupCode), {
      startTime,
      endTime,
    })) {
      const sendTime = Number(msg.sendTime);
      const date = analyticsDayParts(sendTime);
      if (date) {
        daily.set(date.day, (daily.get(date.day) ?? 0) + 1);
      }
    }

    return [...daily.entries()]
      .map(([date, count]) => ({ date, count }))
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  /**
   * Group-wide word cloud: segment every text message, tally word frequencies,
   * return the top `limit`. @-mentions and non-text elements are ignored.
   */
  async getGroupWordCloud(
    groupCode: bigint,
    limit = 150,
    startTime?: number,
    endTime?: number,
  ): Promise<GroupWordCloudItem[]> {
    const counts = new Map<string, number>();

    for await (const msg of this.analysis.messages('group', String(groupCode), {
      startTime,
      endTime,
    })) {
      for (const el of msg.elements) {
        if (el.kind === 'text' && el.textContent) {
          for (const word of segmentWords(String(el.textContent))) {
            counts.set(word, (counts.get(word) ?? 0) + 1);
          }
        }
      }
    }

    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([word, count]) => ({ word, count }));
  }

  /**
   * 「入群批次」分析：三个小时里挤进来的成员够多（≥ max(3, 群总人数 ÷ 20)）就算一批。
   *
   * 判定本身是纯函数（见 {@link ./join_batches}，有单测），这里只负责把原料凑齐：
   * 成员表里的入群时间 / 最后发言 / 等级，加上「每个人发了多少条」——后者走一条
   * `GROUP BY 40020` 的 SQL，有漫游缓存时合并去重后的身份轻量页，不扫全量正文；群总人数取自群详情（拿不到就用有入群
   * 记录的成员数兜底）。
   *
   * 没有漫游缓存时保留原来的数据库聚合快路径。
   */
  async getGroupJoinBatches(
    groupCode: bigint,
    range: AnalyticsRange = {},
  ): Promise<GroupJoinBatchReport> {
    const filter = analyticsBrowseFilter(range);
    const hasCachedMessages =
      (await this.analysis.cachedMessages('group', String(groupCode))).length > 0;
    const [briefs, countByUid, detail] = await Promise.all([
      this.session.groupMembers.listMemberJoinBriefs(groupCode),
      hasCachedMessages
        ? (async () => {
            const counts: Record<string, number> = {};
            for await (const row of this.analysis.messages('group', String(groupCode), range, true))
              if (isSenderUid(row.senderUid))
                counts[row.senderUid] = (counts[row.senderUid] ?? 0) + 1;
            return counts;
          })()
        : this.session.groupMsgs.countBySenders(String(groupCode), filter),
      this.session.groupDetail.getDetail(groupCode).catch(() => null),
    ]);
    const groupMessageTotal = Object.values(countByUid).reduce((sum, n) => sum + n, 0);
    const bounded = filter.start !== undefined || filter.end !== undefined;

    const members = briefs
      .filter(
        (b) =>
          (!bounded || b.joinTime > 0) &&
          (filter.start === undefined || b.joinTime >= filter.start) &&
          (filter.end === undefined || b.joinTime <= filter.end),
      )
      .map((b) => ({
        uid: b.uid,
        uin: b.uin,
        displayName: b.card || b.nick || b.uin || b.uid,
        joinTime: b.joinTime,
        lastSpeakTime: b.lastSpeakTime,
        memberLevel: b.memberLevel,
        messageCount: countByUid[b.uid] ?? 0,
      }));

    const memberTotal = detail && detail.memberCount > 0 ? detail.memberCount : briefs.length;
    return buildJoinBatchReport(members, groupMessageTotal, memberTotal, JOIN_BATCH_WINDOW_SECONDS);
  }

  /**
   * 「小团体」分析：把群消息切成会话（相邻两条间隔超过 5 分钟就是新对话），算出
   * 两个人之间的拉力（同一会话里两人发言条数之积，跨会话求和），前端据此画力图。
   *
   * 扫描走 {@link GroupMsgDb.browseSenderTimeline}（只读发送者 + 时间，不解码正文），
   * 所以即使翻完整个群的历史，也比逐条读正文的接口便宜一个量级。名字只对最终留在
   * 图上的节点批量查一次成员表。
   */
  async getGroupConversationGraph(
    groupCode: bigint,
    opts?: { windowSeconds?: number; maxEdges?: number } & AnalyticsRange,
  ): Promise<GroupConversationGraphReport> {
    const PAGE = 2000;
    const timeline: ConversationMessage[] = [];
    const filter = analyticsBrowseFilter(opts ?? {});
    let cursor: BrowseCursor | undefined;
    if ((await this.analysis.cachedMessages('group', String(groupCode))).length > 0) {
      for await (const row of this.analysis.messages(
        'group',
        String(groupCode),
        opts ?? {},
        true,
      )) {
        const sendTime = Number(row.sendTime);
        if (analyticsDayParts(sendTime)) timeline.push({ senderUid: row.senderUid, sendTime });
      }
    } else
      while (true) {
        const batch = await this.session.groupMsgs.browseSenderTimeline(
          String(groupCode),
          filter,
          cursor,
          PAGE,
        );
        if (batch.length === 0) break;
        for (const row of batch) {
          if (analyticsDayParts(row.sendTime))
            timeline.push({ senderUid: row.uid, sendTime: row.sendTime });
        }
        const last = batch.at(-1)!;
        cursor = { time: last.cursorTime, rowId: last.rowId };
        if (batch.length < PAGE) break;
      }

    const graph = buildConversationGraph(timeline, {
      windowSeconds: opts?.windowSeconds ?? DEFAULT_CONVERSATION_WINDOW_SECONDS,
      maxEdges: opts?.maxEdges ?? DEFAULT_CONVERSATION_MAX_EDGES,
    });

    const uids = graph.nodes.map((n) => n.uid);
    const { names: nameByUid, uins: uinByUid } = await this.resolveGroupDisplayNamesByUids(
      groupCode,
      uids,
    );

    return {
      ...graph,
      nodes: graph.nodes.map((n) => ({
        ...n,
        uin: uinByUid.get(n.uid) ?? '',
        displayName: nameByUid.get(n.uid) || uinByUid.get(n.uid) || n.uid,
      })),
    };
  }

  /**
   * Scan every group I'm in and return the one where MY OWN member level is
   * highest — the target of the WeQ 助手「群数据周报」推文. Cheap path: resolve my
   * uid once (uidMap) and pull just my member row per group; falls back to the
   * relation-graph style brief scan (match by uin) for groups where the direct
   * lookup misses. Returns null if I'm in no group / have no membership rows.
   */
  async pickTopSelfLevelGroup(): Promise<SelfGroupLevel | null> {
    const selfUin = String(this.session.context.uin ?? '');
    if (!selfUin) return null;
    const myUid: string | undefined = this.session.selfUid || undefined;

    const groupDetails = await this.session.groupDetail.listAll(2000, 0);
    let best: SelfGroupLevel | null = null;
    for (const g of groupDetails) {
      const code = g.groupCode.toString();
      let level: number | null = null;

      // Fast path: my member row only (one row, indexed by uid).
      if (myUid) {
        try {
          const rows = await this.session.groupMembers.getMembersByUids(BigInt(code), [myUid]);
          if (rows.length > 0) level = rows[0]!.memberLevel;
        } catch {
          /* fall through to the brief scan */
        }
      }
      // Fallback: brief scan, match my uin (proven in buildRelationGraph).
      if (level === null) {
        try {
          const members = await this.session.groupMembers.listMemberBriefsInGroup(
            BigInt(code),
            MEMBER_SCAN_LIMIT,
          );
          const me = members.find((m) => m.uin && m.uin === selfUin);
          if (me) level = me.memberLevel;
        } catch {
          continue;
        }
      }
      if (level === null) continue;

      if (!best || level > best.myLevel) {
        best = { code, name: g.groupName || code, memberCount: g.memberCount, myLevel: level };
      }
    }
    return best;
  }

  /**
   * One-pass aggregate of a group's selected history — backs the「群数据周报」推文
   * snapshot. Reproduces, in a SINGLE table scan, what getGroupMessageRanking /
   * getGroupActiveHours / getGroupDailyActivity / getGroupWordCloud each compute
   * on their own (they scan the group once apiece); folding them together keeps
   * the cached-once report cheap to rebuild. `group` meta is stitched on by the
   * caller.
   */
  async getGroupStatsReport(
    groupCode: bigint,
    opts?: {
      rankingLimit?: number;
      wordLimit?: number;
      recentYear?: boolean;
      skipTimeline?: boolean;
    } & AnalyticsRange,
  ): Promise<GroupStatsReport> {
    const db = this.session.groupMsgs;
    const code = String(groupCode);
    const range = validateAnalyticsRange(opts ?? {});

    // 默认窗口「最近一年」：以最后一条消息为基准，而不是 now —— 很多群早就
    // 不活跃了，按 now 切会把整段历史排除在外、打开就是空图。
    let startTime = range.startTime;
    let endTime = range.endTime;
    let defaulted = false;
    if (startTime === undefined && endTime === undefined) {
      const latest = opts?.recentYear ? await db.listLatest(code, 1) : [];
      const newest = opts?.recentYear
        ? await this.analysis.latestTime('group', code, latest[0] ? Number(latest[0].sendTime) : 0)
        : 0;
      if (newest > 0) {
        defaulted = true;
        endTime = newest;
        startTime = newest - 365 * 86400;
      }
    }
    const hasRange = startTime !== undefined || endTime !== undefined;
    const trackTimeline = opts?.skipTimeline !== true;
    const scanRange = {
      ...(trackTimeline ? {} : { startTime, endTime }),
      messageIds: range.messageIds,
    };

    const counts = new Map<string, number>(); // uid → message count (range)
    const uins = new Map<string, string>(); // uid → uin
    const hourly: Record<number, number> = {};
    for (let i = 0; i < 24; i++) hourly[i] = 0;
    const daily = new Map<string, number>(); // range daily
    const globalDaily = new Map<string, number>(); // all-time daily
    const senderWeekly = new Map<string, Map<string, number>>();
    const wordCounts = new Map<string, number>();
    let firstMessageTime: number | null = null;
    let lastMessageTime: number | null = null;

    const totals = {
      totalMessages: 0,
      textMessages: 0,
      imageMessages: 0,
      voiceMessages: 0,
      videoMessages: 0,
      emojiMessages: 0,
      otherMessages: 0,
      activeDays: 0,
      speakerCount: 0,
      firstMessageTime: null as number | null,
      lastMessageTime: null as number | null,
    };

    for await (const msg of this.analysis.messages('group', code, scanRange)) {
      const sendTime = Number(msg.sendTime);
      const date = analyticsDayParts(sendTime);
      if (trackTimeline && date) {
        globalDaily.set(date.day, (globalDaily.get(date.day) ?? 0) + 1);
        if (firstMessageTime === null || sendTime < firstMessageTime) firstMessageTime = sendTime;
        if (lastMessageTime === null || sendTime > lastMessageTime) lastMessageTime = sendTime;
      }
      if (
        hasRange &&
        (sendTime <= 0 ||
          (startTime !== undefined && sendTime < startTime) ||
          (endTime !== undefined && sendTime > endTime))
      )
        continue;
      totals.totalMessages++;

      const uid = msg.senderUid || '';
      // 删除/撤回占位行会把 40020 写成群号，不能进「发言人」计数（speakerCount）。
      if (isSenderUid(uid)) {
        counts.set(uid, (counts.get(uid) ?? 0) + 1);
        if (!uins.has(uid) && msg.senderUin > 0n) uins.set(uid, String(msg.senderUin));
      }

      let hasText = false;
      let hasImage = false;
      let hasVoice = false;
      let hasVideo = false;
      let hasEmoji = false;
      for (const el of msg.elements) {
        switch (el.kind) {
          case 'text':
            hasText = true;
            if (el.textContent) {
              for (const word of segmentWords(String(el.textContent))) {
                wordCounts.set(word, (wordCounts.get(word) ?? 0) + 1);
              }
            }
            break;
          case 'at':
            hasText = true;
            break;
          case 'pic':
            hasImage = true;
            break;
          case 'ptt':
            hasVoice = true;
            break;
          case 'video':
            hasVideo = true;
            break;
          case 'face':
          case 'mface':
          case 'emojiBounce':
            hasEmoji = true;
            break;
        }
      }
      if (hasText) totals.textMessages++;
      if (hasImage) totals.imageMessages++;
      if (hasVoice) totals.voiceMessages++;
      if (hasVideo) totals.videoMessages++;
      if (hasEmoji) totals.emojiMessages++;
      if (!hasText && !hasImage && !hasVoice && !hasVideo && !hasEmoji) totals.otherMessages++;

      if (date) {
        hourly[date.hour] = (hourly[date.hour] ?? 0) + 1;
        const key = date.day;
        daily.set(key, (daily.get(key) ?? 0) + 1);
        if (uid) {
          const week = weekStartKey(new Date(sendTime * 1000));
          let byWeek = senderWeekly.get(uid);
          if (!byWeek) {
            byWeek = new Map();
            senderWeekly.set(uid, byWeek);
          }
          byWeek.set(week, (byWeek.get(week) ?? 0) + 1);
        }
        if (totals.firstMessageTime === null || sendTime < totals.firstMessageTime) {
          totals.firstMessageTime = sendTime;
        }
        if (totals.lastMessageTime === null || sendTime > totals.lastMessageTime) {
          totals.lastMessageTime = sendTime;
        }
      }
    }

    totals.activeDays = daily.size;
    totals.speakerCount = counts.size;

    const timelineDaily = trackTimeline
      ? [...globalDaily.entries()]
          .map(([date, count]) => ({ date, count }))
          .sort((a, b) => a.date.localeCompare(b.date))
      : [];
    const timelineWeekly = dailyToWeekly(timelineDaily);
    const weeks = hasRange
      ? buildWeekKeys(startTime ?? firstMessageTime ?? 0, endTime ?? lastMessageTime ?? 0)
      : timelineWeekly.map((w) => w.weekStart);

    // Ranking: top N senders, display names resolved in one batched query.
    const rankingLimit = opts?.rankingLimit ?? 15;
    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, rankingLimit);
    const rankUids = sorted.map(([uid]) => uid);
    const { names: nameByUid, uins: resolvedUins } = await this.resolveGroupDisplayNamesByUids(
      groupCode,
      rankUids,
    );
    for (const [uid, uin] of resolvedUins) {
      if (!uins.has(uid)) uins.set(uid, uin);
    }
    const ranking: GroupMessageRankingItem[] = sorted.map(([uid, messageCount]) => ({
      uid,
      uin: uins.get(uid) ?? '',
      displayName: nameByUid.get(uid) || uins.get(uid) || uid,
      messageCount,
      weekly: seriesForWeeks(weeks, senderWeekly.get(uid) ?? new Map()),
    }));

    const words = [...wordCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, opts?.wordLimit ?? 120)
      .map(([word, count]) => ({ word, count }));

    const dailyArr = [...daily.entries()]
      .map(([date, count]) => ({ date, count }))
      .sort((a, b) => a.date.localeCompare(b.date));

    return {
      totals,
      ranking,
      timeDistribution: hourly,
      daily: dailyArr,
      words,
      range: {
        startTime: startTime ?? null,
        endTime: endTime ?? null,
        defaulted,
      },
      timeline: {
        firstMessageTime,
        lastMessageTime,
        daily: timelineDaily,
        weekly: timelineWeekly,
      },
      weeks,
    };
  }

  /**
   * 我的群活跃排行（近 N 天，days=0 为全部历史）。一次 `GROUP BY 群号` 的聚合数出
   * 「每个群窗口内的消息数」；by='me' 时叠 `senderUid=self` 只数我发的（回答「我在哪个群最
   * 活跃」），by='all' 数群总流量（回答「哪个群最热闹」）。**一条 SQL 覆盖全部群、不扫消息体。**
   *
   * `window` 传显式 [startTime,endTime]（unix 秒）时忽略 days，直接按该窗口统计——
   * 供周报做「上一周」环比等任意区间查询复用同一套聚合。
   *
   * 返回按 count 降序、已带群名的排行；`windowStart/windowEnd` 回传实际统计窗口
   * （unix 秒；全部历史时为 null），供上层如实说明覆盖范围。
   */
  async rankMyGroupsByActivity(
    days = 7,
    by: 'me' | 'all' = 'me',
    window?: { startTime: number; endTime: number },
    opts?: {
      signal?: AbortSignal;
      batchSize?: number;
      onProgress?: (
        partial: Array<{ groupCode: string; groupName: string; count: number }>,
      ) => void;
    },
  ): Promise<{
    windowStart: number | null;
    windowEnd: number | null;
    by: 'me' | 'all';
    items: Array<{ groupCode: string; groupName: string; count: number }>;
  }> {
    const now = Math.floor(Date.now() / 1000);
    const startTime = window ? window.startTime : days > 0 ? now - days * 86400 : undefined;
    const endTime = window ? window.endTime : days > 0 ? now : undefined;
    const selfUid = by === 'me' ? this.session.selfUid : '';

    const groups = await this.session.groupDetail.listAll(2000, 0);
    const nameByCode = new Map(groups.map((g) => [String(g.groupCode), g.groupName]));
    let codes = groups.map((g) => String(g.groupCode));
    if (codes.length === 0) {
      return { windowStart: startTime ?? null, windowEnd: endTime ?? null, by, items: [] };
    }

    const batchSize = opts?.batchSize && opts.batchSize > 0 ? opts.batchSize : 0;
    let counts: Record<string, number>;
    if (batchSize > 0 && codes.length > batchSize && startTime === undefined) {
      const lastTimes = await this.session.groupMsgs
        .lastSendTimes()
        .catch(() => new Map<string, number>());
      codes = [...codes].sort((a, b) => (lastTimes.get(b) ?? 0) - (lastTimes.get(a) ?? 0));
      counts = {};
      for (let i = 0; i < codes.length; i += batchSize) {
        opts?.signal?.throwIfAborted();
        const chunk = codes.slice(i, i + batchSize);
        const partialCounts = await this.session.groupMsgs.countByGroups(chunk, {
          startTime,
          endTime,
          ...(selfUid ? { senderUid: selfUid } : {}),
        });
        Object.assign(counts, partialCounts);
        if (opts?.onProgress) {
          const partialItems = Object.entries(counts)
            .filter(([, count]) => count > 0)
            .map(([code, count]) => ({
              groupCode: code,
              groupName: nameByCode.get(code) || code,
              count,
            }))
            .sort((a, b) => b.count - a.count);
          opts.onProgress(partialItems);
        }
      }
    } else {
      counts = await this.session.groupMsgs.countByGroups(codes, {
        startTime,
        endTime,
        ...(selfUid ? { senderUid: selfUid } : {}),
      });
    }

    const items = codes
      .map((code) => ({
        groupCode: code,
        groupName: nameByCode.get(code) || code,
        count: counts[code] ?? 0,
      }))
      .filter((g) => g.count > 0)
      .sort((a, b) => b.count - a.count);

    return { windowStart: startTime ?? null, windowEnd: endTime ?? null, by, items };
  }
}

/** 灰条（系统提示）不是待办的正文 —— 图片 / 文件 / 文字才算。 */
function isGrayTip(el: Element): boolean {
  return el.kind.startsWith('grayTip');
}
