/**
 * Web cgi facade — access to qq.com web endpoints for one account
 * session (group notice / album list / honor).
 *
 * 这个实例是**跟着账号会话活一整场**的(见 app_context 的服务装配),而 p_skey /
 * cookie jar 在服务端是短命的 —— 读取方法套 {@link withRetry}:cgi 说票据不对
 * (抛 WebAuthError)就清掉该域的缓存、换一套新的重跑一次。不按时间戳猜过期,由 cgi
 * 自己告诉我们,这样既不多打 hook 也没有过期窗口。
 *
 * 前提是各 cgi 包装函数会在票据失效时抛 WebAuthError 而不是静默返回空值 ——
 * 群相册踩过这个坑(过期回的是 200 + code:-3000,被当成「这个群没有相册」)。
 * 新增的相册管理写入只尝试一次，认证拒绝也不自动换票重放。
 */
import { setTimeout as wait } from 'node:timers/promises';
import type { AccountSession } from '@weq/account';
import { buildGiftMallBuyItemRequest } from '@weqbot/protocol';
import { qzonePostBodyHasMore, qzonePostBodyLength } from '../../common/qzone_post_body';
import {
  WebAuthError,
  WebCredentialProvider,
  withRetry,
  type WebCredentialProviderOptions,
  type WebCredential,
  type WebNative,
  type WebTokens,
} from './credential';
import { getFriendDress, type FriendDress } from './friend_dress';
import {
  getGroupAlbumList,
  getGroupAlbumListing,
  uploadGroupAlbumImage,
  type GroupAlbum,
  type UploadGroupAlbumImageParams,
} from './group_album';
import { getGroupAlbumFeed, type GroupAlbumFeedRequest } from './group_album_feed';
import {
  createGroupAlbum,
  modifyGroupAlbum,
  deleteGroupAlbum,
  getGroupAlbumUploadPermission,
  getGroupAlbumDetails,
  type CreateGroupAlbumParams,
  type ModifyGroupAlbumParams,
  type DeleteGroupAlbumParams,
} from './group_album_management';
import {
  getQzoneAlbumList,
  getQzoneAlbumPage,
  getQzoneAlbumDetail,
  getQzoneAlbumMedia,
  getQzoneAlbumVideoUrl,
  type QzoneAlbum,
  type QzoneAlbumMediaResult,
} from './qzone_album';
import {
  getGroupNotice,
  setGroupNotice,
  deleteGroupNotice,
  uploadGroupNoticeImage,
  type GroupNotice,
  type SetGroupNoticeOptions,
} from './group_notice';
import { fetchDaySignedList, dayYmd, type SignedListMember } from './group_signin';
import {
  getGroupEssencePage,
  type GroupEssenceMessage,
  type GroupEssencePage,
} from './group_essence';
import { getHonorList, type HonorType, type HonorMember } from './group_honor';
import {
  commentQzonePublic,
  deleteQzonePublicComment,
  deleteQzonePublicReply,
  forwardQzonePublicFeed,
  getQzonePublicCapabilities,
  getQzoneHomeFeeds,
  getQzoneFeedDetail,
  getQzoneShareArk,
  getQzonePublicComments,
  getQzonePublicFeedDetail,
  getQzonePublicFeeds,
  getQzonePublicReplies,
  replyQzonePublic,
  setQzonePublicCommentLike,
  setQzonePublicFollow,
  setQzonePublicLike,
  setQzonePublicUpvote,
  type QzonePublicComment,
  type QzonePublicContent,
  type QzonePublicFeed,
  type QzonePublicFeedsPage,
  type QzonePublicJson,
  type QzonePublicUser,
} from './qzone_public';
import {
  getQzoneMsgList,
  getQzoneFeeds,
  type QzoneMsgListResult,
  type QzoneFeedsResult,
} from './qzone';
import {
  publishQzoneMsg,
  uploadQzoneImage,
  type QzonePublishResult,
  type QzoneUploadImageResult,
  type QzoneUgcRight,
} from './qzone_publish';
import {
  getQzoneBlog,
  getQzoneBlogComments,
  getQzoneBlogs,
  getQzoneGuestbook,
  getQzoneProfile,
  getQzoneShares,
  getQzoneShareComments,
  getQzoneVideos,
  getQzoneVisitors,
  getQzoneTextPostVisibility,
  setQzoneTextPostVisibility,
  setQzoneProfile,
  deleteQzoneMsg,
  type QzoneProfilePatch,
  type QzoneShareCategory,
  type QzoneTextVisibility,
} from '@weqbot/protocol';
import { setQzoneLike, commentQzoneMsg, type QzoneCommentResult } from './qzone';
import { replyQzoneMsg, forwardQzoneMsg, type QzoneReplyTarget } from './qzone_write_actions';
import {
  collectQzoneInteractions,
  fetchQzoneLikes,
  fetchQzoneLikesResult,
  fetchQzoneFeedCounts,
  type QzoneInteraction,
  type QzoneInteractionTarget,
  type QzoneLike,
} from './qzone_interaction';
import {
  readQzoneComments,
  supplementQzoneComments,
  inclusiveQzoneCommentCount,
} from './qzone_comments';
import { fetchQzoneForwardPage, type QzoneForwardCursor } from './qzone_forwards';
import { fetchQzoneNicknames } from './qzone_people';
import { fetchQzoneContentCounts, fetchQzoneVisitorStats } from './qzone_stats';
import {
  QzonePostNotFoundError,
  fetchQzonePostDetail,
  fetchQzonePostImages,
  supplementQzonePostDetail,
} from './qzone_detail';
import { fetchQzoneRelated, fetchQzoneMemories } from './qzone_recall';
import { getSpecialCare } from './special_care';
import { fetchVipInfo } from './vip_info';
import type { VipInfo } from '../vip';
import { QzoneMediaTypesService } from '../qzone_media_types';
import type { TrpcNative } from '@weqbot/protocol';
import { uploadGroupAlbumVideo, type GroupAlbumVideoUpload } from './group_album_video';
import {
  getQzonePermissionList,
  setQzoneFriendPermission,
  type QzoneFriendPermission,
} from './qzone_friend_permissions';
import { getSelfDress, type SelfDress } from './self_dress';
import { getFriendMutualMark, type FriendMutualMark } from './friend_mutualmark';
import { getDressRank, searchDress, type DressAppId, type DressMallItem } from './dress_mall';
import {
  fetchGiftMallGiftList,
  fetchGiftMallAIDiscStatus,
  fetchGiftMallHomePageExtraInfo,
  fetchGiftMallSingleGiftInfo,
  fetchGiftMallVipInfo,
  fetchGiftMallWall,
  searchGiftMall,
  submitGiftMallBuyItem as submitGiftMallOrder,
} from './gift_mall';
import type {
  GiftMallBuyItemOptions,
  GiftMallBuyItemResponse,
  GiftMallGiftListOptions,
  GiftMallGiftListResponse,
  GiftMallAIDiscStatusResponse,
  GiftMallHomePageExtraResponse,
  GiftMallSearchOptions,
  GiftMallSearchResponse,
  GiftMallSingleGiftInfoResponse,
  GiftMallVipInfoResponse,
  GiftMallWallOptions,
  GiftMallWallResponse,
} from '@weqbot/protocol';

import { projectQzoneArchive } from '../../common/qzone_archive';

const QUN_DOMAIN = 'qun.qq.com';
const QZONE_DOMAIN = 'qzone.qq.com';
const VIP_DOMAIN = 'vip.qq.com';
const TI_DOMAIN = 'ti.qq.com';

export class WebQueryService {
  private readonly creds: WebCredentialProvider;
  private readonly mediaTypes?: QzoneMediaTypesService;
  private readonly qzoneNameCache = new Map<string, { name: string; at: number }>();
  private archiveCapabilities?: {
    expires: number;
    failed: boolean;
    task: Promise<QzonePublicJson | null>;
  };

  /**
   * @param loginPskey 登录时通过 OIDB 收下的 p_skey（域 → p_skey）。seed 进来后第一次
   *   cgi 不必重复请求 OIDB。票据失效时 {@link withRetry} 清掉该域缓存后重取。
   * @param onSeedInvalidated seed 的票据被判失效时调用（落盘那份一起删掉）。
   */
  constructor(
    nt: WebNative & Partial<TrpcNative>,
    session: AccountSession,
    resolvePid: () => number,
    loginPskey?: Record<string, string>,
    onSeedInvalidated?: (domain: string) => void,
    credentialOptions?: WebCredentialProviderOptions,
  ) {
    this.creds = new WebCredentialProvider(
      nt,
      session.context.uin,
      resolvePid,
      onSeedInvalidated,
      credentialOptions,
    );
    if (nt.sendPacket) {
      this.mediaTypes = new QzoneMediaTypesService(
        { sendPacket: nt.sendPacket.bind(nt) },
        resolvePid,
      );
    }
    if (loginPskey) this.creds.seedPskey(loginPskey);
  }

  /** The account-scoped provider shared with startup and one-shot Web features. */
  get credentialProvider(): WebCredentialProvider {
    return this.creds;
  }

  /** Prime the account-wide skey after the QQ session becomes available. */
  primeSkey(pid?: number, clientKey?: Parameters<WebCredentialProvider['primeSkey']>[1]) {
    return this.creds.primeSkey(pid, clientKey);
  }

  getCredential(
    domain: string,
    options?: Parameters<WebCredentialProvider['forDomain']>[1],
  ): Promise<WebCredential> {
    return this.creds.forDomain(domain, options);
  }

  async getWebTokens(
    domain: string,
    { needSkey = false }: { needSkey?: boolean } = {},
  ): Promise<WebTokens> {
    if (needSkey) await this.creds.waitForSkey();
    const credential = await this.creds.forDomain(domain);
    return {
      skey: needSkey ? credential.skey : '',
      pskey: credential.pskey,
      ...(credential.cookie ? { cookie: credential.cookie } : {}),
    };
  }

  async getGroupNotice(groupCode: string): Promise<GroupNotice[]> {
    return withRetry(this.creds, QUN_DOMAIN, (c) => getGroupNotice(c, groupCode));
  }

  async getSpecialCare() {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) => getSpecialCare(cred));
  }

  async uploadGroupAlbumVideo(params: GroupAlbumVideoUpload) {
    const cred = await this.creds.forDomain(QZONE_DOMAIN);
    return uploadGroupAlbumVideo(cred, params);
  }

  async getQzoneFriendPermissionList(kind: QzoneFriendPermission) {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) => getQzonePermissionList(cred, kind));
  }

  async setQzoneFriendPermission(
    kind: QzoneFriendPermission,
    target: string,
    enabled: boolean,
    beforeSend: () => void,
  ) {
    await withRetry(this.creds, QZONE_DOMAIN, (cred) => getQzonePermissionList(cred, kind));
    beforeSend();
    const cred = await this.creds.forDomain(QZONE_DOMAIN);
    await setQzoneFriendPermission(cred, kind, target, enabled, beforeSend);
  }

  async getGroupEssence(
    groupCode: string,
    pageStart = 0,
    pageLimit = 50,
  ): Promise<GroupEssenceMessage[]> {
    return (await this.getGroupEssencePage(groupCode, pageStart, pageLimit)).messages;
  }

  async getGroupEssencePage(
    groupCode: string,
    pageStart = 0,
    pageLimit = 50,
  ): Promise<GroupEssencePage> {
    return withRetry(this.creds, QUN_DOMAIN, (c) =>
      getGroupEssencePage(c, groupCode, pageStart, pageLimit),
    );
  }

  async getGroupAlbumList(groupId: string, beforeSend?: () => void): Promise<GroupAlbum[]> {
    return withRetry(this.creds, QZONE_DOMAIN, (c) => getGroupAlbumList(c, groupId), beforeSend);
  }

  async getGroupAlbumListing(groupId: string, beforeSend?: () => void) {
    return withRetry(this.creds, QZONE_DOMAIN, (c) => getGroupAlbumListing(c, groupId), beforeSend);
  }

  async getGroupAlbumFeed(
    request: GroupAlbumFeedRequest,
    beforeSend?: () => void,
    signal?: AbortSignal,
  ) {
    const check = () => {
      signal?.throwIfAborted();
      beforeSend?.();
    };
    const credentials = {
      forDomain: (domain: string) => {
        check();
        return this.creds.forDomain(domain);
      },
      invalidate: (domain: string) => this.creds.invalidate(domain),
    };
    return withRetry(
      credentials,
      QZONE_DOMAIN,
      (credential) => getGroupAlbumFeed(credential, request, signal),
      check,
    );
  }

  async getGroupAlbumUploadPermission(groupId: string) {
    return withRetry(this.creds, QZONE_DOMAIN, (c) => getGroupAlbumUploadPermission(c, groupId));
  }

  async getGroupAlbumDetails(groupId: string, albumId: string, hostUin: string) {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) =>
      getGroupAlbumDetails(cred, groupId, albumId, hostUin),
    );
  }

  /** 相册写入不走换票重放；beforeSend 在异步取票之后、HTTP 发出之前执行。 */
  async createGroupAlbum(params: CreateGroupAlbumParams) {
    const cred = await this.creds.forDomain(QZONE_DOMAIN);
    return createGroupAlbum(cred, params);
  }

  async modifyGroupAlbum(params: ModifyGroupAlbumParams) {
    const cred = await this.creds.forDomain(QZONE_DOMAIN);
    return modifyGroupAlbum(cred, params);
  }

  async deleteGroupAlbum(params: DeleteGroupAlbumParams) {
    const cred = await this.creds.forDomain(QZONE_DOMAIN);
    return deleteGroupAlbum(cred, params);
  }

  /** 查某人正在用的好友装扮(挂件/名片/来电/输入状态等)。解析不出返回 null。 */
  async getFriendDress(targetUin: string): Promise<FriendDress | null> {
    return withRetry(this.creds, VIP_DOMAIN, (c) => getFriendDress(c, targetUin));
  }

  /** 查**本账号**正在用的全部装扮 —— 含查他人拿不到的气泡/字体。 */
  async getSelfDress(): Promise<SelfDress> {
    return withRetry(this.creds, VIP_DOMAIN, (c) => getSelfDress(c));
  }

  /**
   * 查本账号的会员身份（VIP / SVIP / 大会员 + 年费 + 等级）。
   * 不是会员返回 null；票据失效抛 `WebAuthError`，由 withRetry 换票重试一次。
   */
  async getVipInfo(): Promise<VipInfo | null> {
    return withRetry(this.creds, VIP_DOMAIN, (c) => fetchVipInfo(c));
  }

  /** 读取礼物商城首页推荐、愿望单和服务端页签。 */
  async getGiftMallHomePageExtraInfo(toUin: number): Promise<GiftMallHomePageExtraResponse> {
    return withRetry(this.creds, VIP_DOMAIN, (cred) => fetchGiftMallHomePageExtraInfo(cred, toUin));
  }

  /** 读取礼物列表；空子页签数组使用「最近上新」默认页。 */
  async getGiftMallGiftList(
    toUin: number,
    options: GiftMallGiftListOptions = {},
  ): Promise<GiftMallGiftListResponse> {
    return withRetry(this.creds, VIP_DOMAIN, (cred) => fetchGiftMallGiftList(cred, toUin, options));
  }

  /** 搜索礼物并返回服务端分页游标。 */
  async searchGiftMall(options: GiftMallSearchOptions): Promise<GiftMallSearchResponse> {
    return withRetry(this.creds, VIP_DOMAIN, (cred) => searchGiftMall(cred, options));
  }

  /** 查询礼物详情及针对收礼人的状态。 */
  async getGiftMallSingleGiftInfo(
    giftId: string | number,
    toUin: number,
  ): Promise<GiftMallSingleGiftInfoResponse> {
    return withRetry(this.creds, VIP_DOMAIN, (cred) =>
      fetchGiftMallSingleGiftInfo(cred, giftId, toUin),
    );
  }

  /** 查询礼物对应的会员身份、免费次数和折扣次数。 */
  async getGiftMallVipInfo(giftId: string | number): Promise<GiftMallVipInfoResponse> {
    return withRetry(this.creds, VIP_DOMAIN, (cred) => fetchGiftMallVipInfo(cred, giftId));
  }

  /** 查询送出或收到的礼物墙。游标与时间字段由上次响应原样传入。 */
  async getGiftMallWall(options: GiftMallWallOptions): Promise<GiftMallWallResponse> {
    return withRetry(this.creds, VIP_DOMAIN, (cred) => fetchGiftMallWall(cred, options));
  }

  /** 读取礼物商城 AI 内容披露状态。 */
  async getGiftMallAIDiscStatus(): Promise<GiftMallAIDiscStatusResponse> {
    return withRetry(this.creds, VIP_DOMAIN, (cred) => fetchGiftMallAIDiscStatus(cred));
  }

  /** 提交一次送礼/下单请求；付费分支只返回支付信息，不会替用户付款。 */
  async sendGift(
    options: GiftMallBuyItemOptions,
    beforeSend: () => void,
  ): Promise<GiftMallBuyItemResponse> {
    const request = buildGiftMallBuyItemRequest(options);
    const cred = await this.creds.forDomain(QZONE_DOMAIN);
    return submitGiftMallOrder(cred, request, beforeSend);
  }

  /** 查 `targetUin` 与你之间的互动标识(任务进度/关系标识),按 ti.qq.com 域取 skey/pskey。 */
  async getFriendMutualMark(targetUin: string): Promise<FriendMutualMark> {
    return withRetry(this.creds, TI_DOMAIN, (c) => getFriendMutualMark(c, targetUin));
  }

  /** 装扮商城排行榜。 */
  async getDressRank(appId: DressAppId, pageIndex = 1, pageSize = 20): Promise<DressMallItem[]> {
    return withRetry(this.creds, VIP_DOMAIN, (c) =>
      getDressRank(c, { appId, pageIndex, pageSize }),
    );
  }

  /** 装扮商城搜索。`pageIndex` 从 0 起(与排行榜不同,照接口)。 */
  async searchDress(
    appId: DressAppId,
    keyword: string,
    pageIndex = 0,
    pageSize = 40,
  ): Promise<{ items: DressMallItem[]; total: number }> {
    return withRetry(this.creds, VIP_DOMAIN, (c) =>
      searchDress(c, { appId, keyword, pageIndex, pageSize }),
    );
  }

  async getHonorList(groupCode: string, type: HonorType): Promise<HonorMember[]> {
    return withRetry(this.creds, QUN_DOMAIN, (c) => getHonorList(c, groupCode, type));
  }

  // ───────────────────────── 空友爱看（推荐域 3） ─────────────────────────

  /**
   * 当前账号是否有爱看入口、能否「推」。
   * 入口开关在 `public_qzone_entrance_switch`，推权限在 `can_upvote`；其余字段原样返回。
   */
  async getQzonePublicCapabilities(signal?: AbortSignal): Promise<QzonePublicJson> {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) => getQzonePublicCapabilities(cred, signal));
  }

  /** 推荐流首页(`cursor` 省略)或续页;续页游标绑定当前账号。 */
  async getQzonePublicFeeds(cursor?: string, signal?: AbortSignal): Promise<QzonePublicFeedsPage> {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) => getQzonePublicFeeds(cred, cursor, signal));
  }

  async getQzonePublicFeedDetail(
    feed: QzonePublicFeed,
    signal?: AbortSignal,
  ): Promise<QzonePublicJson> {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) =>
      getQzonePublicFeedDetail(cred, feed, signal),
    );
  }

  async getQzonePublicComments(
    feed: QzonePublicFeed,
    cursor: string,
    signal?: AbortSignal,
  ): Promise<QzonePublicJson> {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) =>
      getQzonePublicComments(cred, feed, cursor, signal),
    );
  }

  async getQzonePublicReplies(
    feed: QzonePublicFeed,
    comment: QzonePublicComment,
    cursor = '',
    pageSize = 20,
    signal?: AbortSignal,
  ): Promise<QzonePublicJson> {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) =>
      getQzonePublicReplies(cred, feed, comment, cursor, pageSize, signal),
    );
  }

  /** 推 / 取消推 —— 与普通赞是两个独立接口。写操作不换票重放。 */
  async setQzonePublicUpvote(
    feed: QzonePublicFeed,
    enable = true,
    beforeSend?: () => void,
  ): Promise<QzonePublicJson> {
    const cred = await this.creds.forDomain(QZONE_DOMAIN);
    beforeSend?.();
    return setQzonePublicUpvote(cred, feed, enable);
  }

  async setQzonePublicLike(
    feed: QzonePublicFeed,
    enable = true,
    beforeSend?: () => void,
  ): Promise<QzonePublicJson> {
    const cred = await this.creds.forDomain(QZONE_DOMAIN);
    beforeSend?.();
    return setQzonePublicLike(cred, feed, enable);
  }

  /** 给评论点赞;给 `reply` 时改为给该回复点赞。 */
  async setQzonePublicCommentLike(
    feed: QzonePublicFeed,
    comment: QzonePublicComment,
    enable = true,
    reply?: QzonePublicComment,
    beforeSend?: () => void,
  ): Promise<QzonePublicJson> {
    const cred = await this.creds.forDomain(QZONE_DOMAIN);
    beforeSend?.();
    return setQzonePublicCommentLike(cred, feed, comment, enable, reply);
  }

  /** 加关注 / 取消关注推荐动态作者。 */
  async setQzonePublicFollow(
    feed: QzonePublicFeed,
    enable = true,
    beforeSend?: () => void,
  ): Promise<QzonePublicJson> {
    const cred = await this.creds.forDomain(QZONE_DOMAIN);
    beforeSend?.();
    return setQzonePublicFollow(cred, feed, enable);
  }

  /**
   * 评论推荐动态。`self` 是操作者身份 —— 本账号 uin/uid/nick,
   * 由上层用 session + profile 填好（服务层不读库）,uid 缺省为空串。
   */
  async commentQzonePublic(
    feed: QzonePublicFeed,
    self: QzonePublicUser,
    content: QzonePublicContent,
    beforeSend?: () => void,
  ): Promise<QzonePublicJson> {
    const cred = await this.creds.forDomain(QZONE_DOMAIN);
    beforeSend?.();
    return commentQzonePublic(cred, feed, self, content);
  }

  /** 回复推荐动态里的某条评论;给 `reply` 时变成回复该回复。 */
  async replyQzonePublic(
    feed: QzonePublicFeed,
    self: QzonePublicUser,
    comment: QzonePublicComment,
    content: QzonePublicContent,
    reply?: QzonePublicComment,
    beforeSend?: () => void,
  ): Promise<QzonePublicJson> {
    const cred = await this.creds.forDomain(QZONE_DOMAIN);
    beforeSend?.();
    return replyQzonePublic(cred, feed, self, comment, content, reply);
  }

  async deleteQzonePublicComment(
    feed: QzonePublicFeed,
    comment: QzonePublicComment,
    beforeSend?: () => void,
  ): Promise<QzonePublicJson> {
    const cred = await this.creds.forDomain(QZONE_DOMAIN);
    beforeSend?.();
    return deleteQzonePublicComment(cred, feed, comment);
  }

  async deleteQzonePublicReply(
    feed: QzonePublicFeed,
    comment: QzonePublicComment,
    reply: QzonePublicComment,
    beforeSend?: () => void,
  ): Promise<QzonePublicJson> {
    const cred = await this.creds.forDomain(QZONE_DOMAIN);
    beforeSend?.();
    return deleteQzonePublicReply(cred, feed, comment, reply);
  }

  async forwardQzonePublicFeed(
    feed: QzonePublicFeed,
    reason = '',
    beforeSend?: () => void,
  ): Promise<QzonePublicJson> {
    const cred = await this.creds.forDomain(QZONE_DOMAIN);
    beforeSend?.();
    return forwardQzonePublicFeed(cred, feed, reason);
  }

  /** 可见媒体的原生类型补全，不影响 Web 列表与正文读取。 */
  async getQzoneMediaTypes(ownerUin: string, tid: string, time: number, signal?: AbortSignal) {
    if (!this.mediaTypes) throw new Error('当前会话不支持空间媒体类型读取。');
    return this.mediaTypes.read({ ownerUin, tid, time }, signal);
  }
  async getQzoneNativeDetail(
    ownerUin: string,
    tid: string,
    time: number,
    signal?: AbortSignal,
    refresh = false,
  ) {
    if (!this.mediaTypes) throw new Error('当前会话不支持空间原生详情。');
    return this.mediaTypes.readDetail({ ownerUin, tid, time }, signal, refresh);
  }

  private qzoneArchiveCapabilities(refresh = false) {
    if (
      !this.archiveCapabilities ||
      this.archiveCapabilities.expires <= Date.now() ||
      (refresh && this.archiveCapabilities.failed)
    ) {
      const task = this.getQzonePublicCapabilities().catch(() => null);
      this.archiveCapabilities = { expires: Date.now() + 60_000, failed: false, task };
      void task.then((value) => {
        if (this.archiveCapabilities?.task === task)
          this.archiveCapabilities.failed = value === null;
      });
    }
    return this.archiveCapabilities.task;
  }

  async getQzoneArchiveState(
    ownerUin: string,
    tid: string,
    time: number,
    selfUin: string,
    signal?: AbortSignal,
    refresh = false,
  ) {
    const [detail, flags] = await Promise.all([
      this.getQzoneNativeDetail(ownerUin, tid, time, signal, refresh),
      this.qzoneArchiveCapabilities(refresh),
    ]);
    signal?.throwIfAborted();
    const flag = (key: string) =>
      flags?.[key] === true || flags?.[key] === 1 || flags?.[key] === '1';
    const available = flag('public_qzone_entrance_switch');
    const view = projectQzoneArchive(detail, ownerUin === selfUin);
    return {
      ...view,
      showUpvote: view.showUpvote && available && flag('can_upvote'),
      canContribute: view.canContribute && available,
      canUncontribute: view.canUncontribute && available,
      canUnarchive: view.canUnarchive && available,
      capabilitiesObserved: flags !== null,
      upvote: detail.upvote ?? null,
    };
  }

  async setQzoneArchiveState(
    ownerUin: string,
    tid: string,
    time: number,
    selfUin: string,
    action: import('@weqbot/protocol').QzoneArchiveAction,
    beforeSend: () => void,
    signal?: AbortSignal,
  ) {
    if (!this.mediaTypes) throw new Error('当前会话不支持空间状态操作。');
    const flags = await this.qzoneArchiveCapabilities();
    const available = flags?.public_qzone_entrance_switch;
    if (available !== true && available !== 1 && available !== '1')
      throw new Error('当前账号的空友爱看入口未开放或暂未读取成功。');
    return this.mediaTypes.setArchive({ ownerUin, tid, time }, selfUin, action, beforeSend, signal);
  }

  async qzoneHome(targetUin: string, cursor?: string) {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) =>
      getQzoneHomeFeeds(cred, targetUin, cursor),
    );
  }

  qzoneBlogs(targetUin: string, offset: number, signal?: AbortSignal) {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) =>
      getQzoneBlogs(cred, targetUin, offset, 20, signal),
    );
  }

  qzoneBlog(targetUin: string, blogId: string, signal?: AbortSignal) {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) =>
      getQzoneBlog(cred, targetUin, blogId, signal),
    );
  }

  qzoneBlogComments(targetUin: string, blogId: string, offset: number, signal?: AbortSignal) {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) =>
      getQzoneBlogComments(cred, targetUin, blogId, offset, 20, signal),
    );
  }

  qzoneShares(targetUin: string, category: QzoneShareCategory, page: number, signal?: AbortSignal) {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) =>
      getQzoneShares(cred, targetUin, category, page, signal),
    );
  }

  qzoneShareComments(targetUin: string, shareId: string, page: number, signal?: AbortSignal) {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) =>
      getQzoneShareComments(cred, targetUin, shareId, page, signal),
    );
  }

  qzoneVisitors(targetUin: string, page: number, signal?: AbortSignal) {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) =>
      getQzoneVisitors(cred, targetUin, page, signal),
    );
  }

  qzoneGuestbook(targetUin: string, offset: number, signal?: AbortSignal) {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) =>
      getQzoneGuestbook(cred, targetUin, offset, signal),
    );
  }

  qzoneVideos(targetUin: string, offset: number, signal?: AbortSignal) {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) =>
      getQzoneVideos(cred, targetUin, offset, signal),
    );
  }

  async qzoneHomeMetadata(selfUin: string, targetUin: string, signal?: AbortSignal) {
    const [stats, visitors, albums, board] = await Promise.all([
      this.getQzoneSpaceStats(targetUin, signal),
      selfUin === targetUin ? null : this.qzoneVisitors(targetUin, 1, signal).catch(() => null),
      withRetry(this.creds, QZONE_DOMAIN, (cred) =>
        getQzoneAlbumPage(cred, targetUin, 0, 1, signal),
      ).catch(() => null),
      this.qzoneGuestbook(targetUin, 0, signal).catch(() => null),
    ]);
    signal?.throwIfAborted();
    return {
      ...stats,
      totalCount: visitors?.totalCount ?? stats.totalCount,
      todayCount: visitors?.todayCount ?? stats.todayCount,
      albumCount: albums?.total ?? null,
      messageCount: board?.total ?? null,
      greeting: board?.greeting || '',
    };
  }

  async qzoneSpaceProfile(targetUin: string) {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) =>
      getQzoneProfile(cred, cred.uin, targetUin),
    );
  }

  async updateQzoneSpaceProfile(
    targetUin: string,
    patch: QzoneProfilePatch,
    beforeSend: () => void,
  ) {
    const cred = await this.creds.forDomain(QZONE_DOMAIN);
    if (cred.uin !== targetUin) throw new Error('只能编辑本人空间资料');
    beforeSend();
    await setQzoneProfile(cred, targetUin, patch);
  }

  async qzoneOrdinaryDetail(hostUin: string, tid: string) {
    if (!/^[\da-f]{24}$/i.test(tid) || String(Buffer.from(tid, 'hex').readUInt32LE(0)) !== hostUin)
      throw new Error('说说身份无法核对');
    return withRetry(this.creds, QZONE_DOMAIN, (cred) => getQzoneFeedDetail(cred, tid));
  }

  async qzoneOrdinaryShare(hostUin: string, tid: string) {
    const detail = await this.qzoneOrdinaryDetail(hostUin, tid);
    return this.qzoneFeedShare(detail.feed);
  }

  async qzoneFeedShare(feed: Record<string, unknown>) {
    const cred = await this.creds.forDomain(QZONE_DOMAIN);
    return getQzoneShareArk(cred, feed);
  }

  async removeQzonePost(hostUin: string, tid: string, current: () => void) {
    const cred = await this.creds.forDomain(QZONE_DOMAIN);
    if (cred.uin !== hostUin) throw new Error('只能删除本人空间的说说');
    await this.qzoneOrdinaryDetail(hostUin, tid);
    current();
    await deleteQzoneMsg(cred, hostUin, tid);
    return (
      (await this.confirmQzonePostWrite(hostUin, tid, 'missing', current))?.state === 'missing'
    );
  }

  async qzoneTextPostVisibility(selfUin: string, tid: string) {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) => {
      if (cred.uin !== selfUin) throw new Error('账号已切换，请重新打开说说。');
      return getQzoneTextPostVisibility(cred, tid);
    });
  }

  async updateQzoneTextPostVisibility(
    selfUin: string,
    tid: string,
    expected: QzoneTextVisibility,
    visibility: QzoneTextVisibility,
    current: () => void,
  ) {
    const cred = await this.creds.forDomain(QZONE_DOMAIN, { requireFullCookie: true });
    current();
    if (cred.uin !== selfUin) throw new Error('账号已切换，请重新打开说说。');
    try {
      return await setQzoneTextPostVisibility(cred, tid, expected, visibility, current);
    } catch (error) {
      if (error instanceof WebAuthError) this.creds.invalidate(QZONE_DOMAIN);
      throw error;
    }
  }

  async readPublishedQzonePost(hostUin: string, tid: string, current: () => void) {
    const result = await this.confirmQzonePostWrite(hostUin, tid, 'present', current);
    return result?.state === 'present' ? result.post : null;
  }

  private async confirmQzonePostWrite(
    hostUin: string,
    tid: string,
    expected: 'present' | 'missing',
    current: () => void,
  ) {
    const signal = AbortSignal.timeout(6000);
    for (const delay of [0, 350, 1000]) {
      if (delay) await wait(delay, undefined, { signal }).catch(() => {});
      current();
      if (signal.aborted) break;
      const observed = await this.getQzonePostDetail(hostUin, tid, signal).then(
        ({ post }) => ({ state: 'present' as const, post }),
        (error: unknown) =>
          error instanceof QzonePostNotFoundError ? { state: 'missing' as const } : null,
      );
      current();
      if (signal.aborted) break;
      if (
        observed?.state === expected &&
        (observed.state === 'missing' || observed.post.tid.toLowerCase() === tid.toLowerCase())
      )
        return observed;
    }
    return null;
  }

  /** 某个空间的说说列表;`pos`+`num` 可稳定深翻历史。 */
  async getQzoneMsgList(
    targetUin: string,
    pos = 0,
    num = 20,
    captureRaw?: (text: string) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<QzoneMsgListResult> {
    return withRetry(this.creds, QZONE_DOMAIN, (c) =>
      getQzoneMsgList(c, targetUin, pos, num, captureRaw, signal),
    );
  }

  /** Friend-feed pages use the previous response's continuation. */
  async getQzoneFeeds(
    selfUin?: string,
    pageNum = 1,
    count = 10,
    signal?: AbortSignal,
    cursor?: string,
    scope: 0 | 7 = 0,
  ): Promise<QzoneFeedsResult> {
    return withRetry(this.creds, QZONE_DOMAIN, (c) =>
      getQzoneFeeds(c, selfUin ?? c.uin, pageNum, count, signal, cursor, scope),
    );
  }

  getQzonePostDetail(
    targetUin: string,
    tid: string,
    signal?: AbortSignal,
    captureRaw?: (text: string) => Promise<void>,
  ): ReturnType<typeof fetchQzonePostDetail>;
  getQzonePostDetail(
    targetUin: string,
    tid: string,
    signal: AbortSignal | undefined,
    captureRaw: ((text: string) => Promise<void>) | undefined,
    time: number | undefined,
    observedBodyLength?: number,
  ): Promise<NonNullable<ReturnType<typeof supplementQzonePostDetail>>>;
  async getQzonePostDetail(
    targetUin: string,
    tid: string,
    signal?: AbortSignal,
    captureRaw?: (text: string) => Promise<void>,
    time?: number,
    observedBodyLength?: number,
  ) {
    signal?.throwIfAborted();
    const readWeb = async () => {
      const detail = await withRetry(this.creds, QZONE_DOMAIN, (cred) =>
        fetchQzonePostDetail(cred, targetUin, tid, signal, captureRaw),
      );
      if (observedBodyLength === undefined) return detail;
      const contentHasMore = qzonePostBodyHasMore(
        detail,
        qzonePostBodyLength(detail.content) < observedBodyLength,
      );
      return contentHasMore === detail.contentHasMore ? detail : { ...detail, contentHasMore };
    };
    if (time === undefined || !Number.isSafeInteger(time) || time <= 0) return readWeb();
    let webError: unknown;
    const web = await readWeb().catch((error: unknown) => {
      webError = error;
      return null;
    });
    signal?.throwIfAborted();
    if (web?.contentHasMore === false) return web;
    const native = this.mediaTypes
      ? await this.getQzoneNativeDetail(targetUin, tid, time, signal).catch(() => null)
      : null;
    signal?.throwIfAborted();
    const result = supplementQzonePostDetail(web, native);
    if (!result) throw webError ?? new Error('暂时无法读取说说详情。');
    return result;
  }

  async getQzonePostImages(
    targetUin: string,
    tid: string,
    signal?: AbortSignal,
    captureRaw?: (text: string) => Promise<void>,
  ) {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) =>
      fetchQzonePostImages(cred, targetUin, tid, signal, captureRaw),
    );
  }

  async getQzoneRelated(offset: number, signal?: AbortSignal) {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) => fetchQzoneRelated(cred, offset, signal));
  }

  async getQzoneMemories(year: number, signal?: AbortSignal) {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) => fetchQzoneMemories(cred, year, signal));
  }

  async getQzoneAlbumPage(targetUin: string, offset: number, signal?: AbortSignal) {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) =>
      getQzoneAlbumPage(cred, targetUin, offset, 40, signal),
    );
  }

  async getQzoneAlbumDetail(
    targetUin: string,
    albumId: string,
    picKey: string,
    signal?: AbortSignal,
  ) {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) =>
      getQzoneAlbumDetail(cred, targetUin, albumId, picKey, signal),
    );
  }

  /**
   * Best-effort 读取某空间若干说说的评论 + 点赞（空间动态页 HTML 解析）。
   * 供好友空间导出「补全互动」使用；互动缺失不抛错(空桶)，拉取失败抛错。
   */
  async getQzoneStructuredComments(
    targetUin: string,
    tid: string,
    signal?: AbortSignal,
  ): Promise<QzoneInteraction> {
    const snapshot = await withRetry(this.creds, QZONE_DOMAIN, (cred) =>
      readQzoneComments(cred, targetUin, tid, { signal }),
    );
    const inclusive = inclusiveQzoneCommentCount(snapshot);
    return {
      coverage: 'observed',
      comments: [...snapshot.comments, ...snapshot.replies],
      likes: [],
      commentCountInclusive: inclusive,
      fieldCoverage: {
        comments: snapshot.countMatched ? 'complete' : 'observed',
        replies: inclusive !== null ? 'complete' : 'observed',
        likes: 'unobserved',
      },
    };
  }

  async getQzoneInteractions(
    targetUin: string,
    targets: QzoneInteractionTarget[],
    signal?: AbortSignal,
    captureRaw?: (text: string, kind?: 'feeds' | 'comments', tid?: string) => Promise<void>,
  ): Promise<Map<string, QzoneInteraction>> {
    return withRetry(this.creds, QZONE_DOMAIN, async (c) => {
      let legacy: Map<string, QzoneInteraction>;
      try {
        legacy = await collectQzoneInteractions(c, targetUin, targets, captureRaw, signal);
      } catch (error) {
        signal?.throwIfAborted();
        const classified = error as { kind?: string; name?: string };
        if (
          classified.kind === 'rate-limit' ||
          classified.kind === 'authentication' ||
          classified.name === 'WebAuthError'
        )
          throw error;
        legacy = new Map(
          targets.map((target) => [
            target.tid,
            {
              comments: [],
              likes: [],
              coverage: 'unobserved' as const,
              fieldCoverage: {
                comments: 'failed' as const,
                replies: 'failed' as const,
                likes: 'failed' as const,
              },
            },
          ]),
        );
      }
      return supplementQzoneComments(c, targetUin, targets, legacy, captureRaw, signal);
    });
  }

  /**
   * 读某条说说的点赞名单（r.qzone qz_opcnt2，结构化 uin+昵称）。
   * 比动态页 HTML 里的 user-list 稳定（HTML 偶发不渲染名单）。
   */
  async getQzoneLikesResult(
    targetUin: string,
    tid: string,
    signal?: AbortSignal,
    captureRaw?: (text: string) => Promise<void>,
  ) {
    return withRetry(this.creds, QZONE_DOMAIN, (c) =>
      fetchQzoneLikesResult(c, targetUin, tid, signal, captureRaw),
    );
  }

  async getQzoneFeedCounts(key: string, appid: 4 | 311, signal?: AbortSignal) {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) =>
      fetchQzoneFeedCounts(cred, key, appid, signal),
    );
  }

  async getQzoneSpaceStats(targetUin: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const visitors = await withRetry(this.creds, QZONE_DOMAIN, async (cred) =>
      targetUin === cred.uin
        ? fetchQzoneVisitorStats(cred, signal)
        : { totalCount: null, todayCount: null },
    ).catch(() => ({ totalCount: null, todayCount: null }));
    try {
      const counts = await withRetry(this.creds, QZONE_DOMAIN, (cred) =>
        fetchQzoneContentCounts(cred, targetUin, signal),
      );
      signal?.throwIfAborted();
      return { ...counts, ...visitors };
    } catch {
      signal?.throwIfAborted();
      return { postCount: null, photoCount: null, ...visitors };
    }
  }

  async getQzoneForwardPage(
    targetUin: string,
    tid: string,
    cursor: QzoneForwardCursor | null = null,
    signal?: AbortSignal,
  ) {
    return withRetry(this.creds, QZONE_DOMAIN, (cred) =>
      fetchQzoneForwardPage(cred, targetUin, tid, cursor, signal),
    );
  }

  /** Batch public nicknames; these are not friend remarks. */
  async getQzoneNicknames(
    uins: readonly string[],
    signal?: AbortSignal,
  ): Promise<Record<string, string>> {
    const names: Record<string, string> = {};
    const missing: string[] = [];
    const now = Date.now();
    for (const uin of new Set(uins)) {
      const cached = this.qzoneNameCache.get(uin);
      if (cached && now - cached.at < 5 * 60 * 1000) names[uin] = cached.name;
      else missing.push(uin);
    }
    for (let offset = 0; offset < missing.length; offset += 40) {
      signal?.throwIfAborted();
      let loaded: Record<string, string>;
      try {
        loaded = await withRetry(this.creds, QZONE_DOMAIN, (c) =>
          fetchQzoneNicknames(c, missing.slice(offset, offset + 40), signal),
        );
      } catch (error) {
        signal?.throwIfAborted();
        if (!Object.keys(names).length) throw error;
        break; // Preserve names already read if a later batch fails.
      }
      for (const [uin, name] of Object.entries(loaded)) {
        this.qzoneNameCache.set(uin, { name, at: now });
        names[uin] = name;
      }
    }
    while (this.qzoneNameCache.size > 2000)
      this.qzoneNameCache.delete(this.qzoneNameCache.keys().next().value!);
    return names;
  }

  /** One summary page supplies the original root-comment total, without fetching every page. */
  async getQzoneCommentCount(
    targetUin: string,
    tid: string,
    signal?: AbortSignal,
  ): Promise<number | null> {
    return withRetry(
      this.creds,
      QZONE_DOMAIN,
      async (c) =>
        (await readQzoneComments(c, targetUin, tid, { maxPages: 1, signal })).reportedTotal,
    );
  }

  async getQzoneLikes(targetUin: string, tid: string, signal?: AbortSignal): Promise<QzoneLike[]> {
    return withRetry(this.creds, QZONE_DOMAIN, (c) => fetchQzoneLikes(c, targetUin, tid, signal));
  }

  /**
   * 上传一张图（base64）到 Qzone 图床，返回 richval 等元数据。
   * 多图发表：每张调一次，把 richval 收进数组再传给 {@link publishQzone}。
   */
  async uploadQzoneImage(
    imageBase64: string,
    beforeSend?: () => void,
  ): Promise<QzoneUploadImageResult> {
    return withRetry(this.creds, QZONE_DOMAIN, (c) => uploadQzoneImage(c, imageBase64), beforeSend);
  }

  /**
   * 发表一条说说（图文）到本账号的空间。`richvals` 为上传图片得到的 richval
   * 数组（多图内部用 `\t` 拼接），空数组即纯文字。发表是主动写行为，Qzone
   * 对高频风控 —— 调用方自行限流。
   */
  async publishQzone(
    content: string,
    richvals: string[],
    ugcRight: QzoneUgcRight = 1,
    targetUins?: string[],
  ): Promise<QzonePublishResult> {
    return withRetry(this.creds, QZONE_DOMAIN, (c) =>
      publishQzoneMsg(c, content, richvals, ugcRight, targetUins),
    );
  }

  /** 某 QQ 空间（自己或好友）的相册列表。 */
  async getQzoneAlbums(targetUin: string): Promise<QzoneAlbum[]> {
    return withRetry(this.creds, QZONE_DOMAIN, (c) => getQzoneAlbumList(c, targetUin));
  }

  /** 某相册内媒体（照片/视频）列表；`topicId` = 相册列表里的 `album.id`。 */
  async getQzoneAlbumPhotos(
    targetUin: string,
    topicId: string,
    pageStart = 0,
    pageNum = 30,
  ): Promise<QzoneAlbumMediaResult> {
    return withRetry(this.creds, QZONE_DOMAIN, (c) =>
      getQzoneAlbumMedia(c, targetUin, topicId, pageStart, pageNum),
    );
  }

  /** 相册视频本体 mp4 URL（列表只给封面，本体按 picKey 另查）。 */
  async getQzoneAlbumVideoUrl(targetUin: string, topicId: string, picKey: string): Promise<string> {
    return withRetry(this.creds, QZONE_DOMAIN, (c) =>
      getQzoneAlbumVideoUrl(c, targetUin, topicId, picKey),
    );
  }

  // ───────────────────────── 群公告 / 打卡 / 相册（写） ─────────────────────────

  /** 发送群公告（普通 / 新成员）。 */
  async setGroupNotice(
    groupCode: string,
    content: string,
    options: SetGroupNoticeOptions = {},
    beforeSend?: () => void,
  ): Promise<{ noticeId?: string }> {
    return withRetry(
      this.creds,
      QUN_DOMAIN,
      (c) => setGroupNotice(c, groupCode, content, options),
      beforeSend,
    );
  }

  /** 删除一条群公告（`fid` = 列表里的 `noticeId`）。 */
  async deleteGroupNotice(groupCode: string, fid: string, beforeSend?: () => void): Promise<void> {
    return withRetry(
      this.creds,
      QUN_DOMAIN,
      (c) => deleteGroupNotice(c, groupCode, fid),
      beforeSend,
    );
  }

  /** 上传公告图片，返回可直接填进 `setGroupNotice({ picId })` 的元数据。 */
  async uploadGroupNoticeImage(image: Uint8Array, beforeSend?: () => void) {
    return withRetry(this.creds, QUN_DOMAIN, (c) => uploadGroupNoticeImage(c, image), beforeSend);
  }

  /** 某群某天的打卡列表（`dayYmd` 缺省今天，本地时区）。 */
  async getDaySignedList(
    groupId: string,
    options: { dayYmd?: string; offset?: number; limit?: number } = {},
  ): Promise<SignedListMember[]> {
    return withRetry(this.creds, QUN_DOMAIN, (c) =>
      fetchDaySignedList(c, {
        groupId,
        dayYmd: options.dayYmd ?? dayYmd(),
        ...(options.offset !== undefined ? { offset: options.offset } : {}),
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
      }),
    );
  }

  /** 上传一张图片到群相册（写操作，不自动重试）。 */
  async uploadGroupAlbumImage(params: UploadGroupAlbumImageParams): Promise<{ session: string }> {
    return withRetry(
      this.creds,
      QZONE_DOMAIN,
      (c) => uploadGroupAlbumImage(c, params),
      params.beforeSend,
    );
  }

  /** 点赞 / 取消一条说说。 */
  async setQzoneLike(
    targetUin: string,
    tid: string,
    like: boolean,
    abstime = 0,
    beforeSend?: () => void,
  ): Promise<void> {
    return withRetry(
      this.creds,
      QZONE_DOMAIN,
      (c) => setQzoneLike(c, targetUin, tid, like, abstime),
      beforeSend,
    );
  }

  async replyQzone(
    hostUin: string,
    tid: string,
    target: QzoneReplyTarget,
    content: string,
    imageUrl?: string,
    beforeSend?: () => void,
  ): Promise<void> {
    return withRetry(
      this.creds,
      QZONE_DOMAIN,
      (cred) => replyQzoneMsg(cred, hostUin, tid, target, content, imageUrl),
      beforeSend,
    );
  }

  async forwardQzone(
    hostUin: string,
    tid: string,
    reason: string,
    beforeSend?: () => void,
  ): Promise<void> {
    return withRetry(
      this.creds,
      QZONE_DOMAIN,
      (cred) => forwardQzoneMsg(cred, hostUin, tid, reason),
      beforeSend,
    );
  }

  /** 评论一条说说（`richType` / `richval` 用于带图评论，必须成对）。 */
  async commentQzone(
    hostUin: string,
    tid: string,
    content: string,
    richType?: number,
    richval?: string,
    beforeSend?: () => void,
  ): Promise<QzoneCommentResult> {
    return withRetry(
      this.creds,
      QZONE_DOMAIN,
      (c) => commentQzoneMsg(c, hostUin, tid, content, richType, richval),
      beforeSend,
    );
  }
}

export type {
  QzonePublishResult,
  QzoneUploadImageResult,
  QzoneUgcRight,
} from './qzone_publish';

export {
  computeBkn,
  cookieHeader,
  WebAuthError,
  WebCredentialProvider,
  withRetry,
} from './credential';
export type {
  WebCredential,
  WebCredentialProviderOptions,
  WebNative,
  WebTokens,
} from './credential';
export { getFriendDress } from './friend_dress';
export type { FriendDress, FriendDressItem } from './friend_dress';
export { getSelfDress } from './self_dress';
export { fetchVipInfo, normalizeVipPayload, parseExpireTime } from './vip_info';
export type { RawVipUserInfo } from './vip_info';
export { getFriendMutualMark } from './friend_mutualmark';
export type {
  FriendMutualMark,
  FriendMarkCategory,
  FriendMark,
  FriendMarkLevel,
} from './friend_mutualmark';
export type { SelfDress, SelfDressItem } from './self_dress';
export { dressKind } from './dress_kind';
export {
  getGroupNotice,
  setGroupNotice,
  deleteGroupNotice,
  uploadGroupNoticeImage,
  resolveGroupNoticeOptions,
  parseGroupNoticeImageUploadResponse,
  GROUP_NOTICE_TYPE_NORMAL,
  GROUP_NOTICE_TYPE_NEW_MEMBERS,
} from './group_notice';
export type {
  GroupNotice,
  GroupNoticeImage,
  SetGroupNoticeOptions,
  ResolvedGroupNoticeOptions,
} from './group_notice';
export { fetchDaySignedList, mapDaySignedList, dayYmd } from './group_signin';
export type { SignedListMember, FetchDaySignedListParams } from './group_signin';
export { getGroupEssence } from './group_essence';
export type { GroupEssenceMessage, GroupEssenceContent } from './group_essence';
export { getGroupAlbumList, uploadGroupAlbumImage } from './group_album';
export {
  createGroupAlbum,
  modifyGroupAlbum,
  deleteGroupAlbum,
  getGroupAlbumUploadPermission,
} from './group_album_management';
export type {
  CreateGroupAlbumParams,
  ModifyGroupAlbumParams,
  DeleteGroupAlbumParams,
  GroupAlbumUploadPermission,
} from './group_album_management';
export type { GroupAlbum, UploadGroupAlbumImageParams } from './group_album';
export { getHonorList, HonorType } from './group_honor';
export type { HonorMember } from './group_honor';
export {
  commentQzonePublic,
  deleteQzonePublicComment,
  deleteQzonePublicReply,
  forwardQzonePublicFeed,
  getQzonePublicCapabilities,
  getQzonePublicComments,
  getQzonePublicFeedDetail,
  getQzonePublicFeeds,
  getQzonePublicReplies,
  replyQzonePublic,
  setQzonePublicCommentLike,
  setQzonePublicFollow,
  setQzonePublicLike,
  setQzonePublicUpvote,
} from './qzone_public';
export type {
  QzonePublicComment,
  QzonePublicContent,
  QzonePublicFeed,
  QzonePublicFeedsPage,
  QzonePublicJson,
  QzonePublicUser,
} from './qzone_public';
export {
  getQzoneMsgList,
  getQzoneFeeds,
  mapMsgList,
  mapFeeds,
  parseQzoneJson,
  parseQzoneCallback,
} from './qzone';
export type {
  QzoneEmotion,
  QzoneEmotionVideo,
  QzoneMsgListResult,
  QzoneFeed,
  QzoneFeedsResult,
} from './qzone';
export { getQzoneAlbumList, getQzoneAlbumMedia, getQzoneAlbumVideoUrl } from './qzone_album';
export type { QzoneAlbum, QzoneAlbumPhoto, QzoneAlbumMediaResult } from './qzone_album';
export {
  collectQzoneInteractions,
  fetchQzoneLikes,
  fetchQzoneLikesResult,
  parseFeeds3Comments,
  parseFeeds3Likes,
} from './qzone_interaction';
export type {
  QzoneComment,
  QzoneLike,
  QzoneInteraction,
  QzoneInteractionTarget,
} from './qzone_interaction';

export { setQzoneLike, commentQzoneMsg } from './qzone';
export type { QzoneCommentResult } from './qzone';
