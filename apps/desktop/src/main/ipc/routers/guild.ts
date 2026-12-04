import { fetchWebTokens, OperationError } from '@weq/service';
import {
  createGuildPostComment,
  GuildRpcError,
  getGuildCurrentUserInfo,
  getGuildDynamicPage,
  getGuildFeedPage,
  getGuildInfo,
  getGuildMemberPage,
  getGuildMessages,
  getGuildPostCommentPage,
  getGuildPostDetail,
  getGuildPostReplyPage,
  getGuildPostShareUrl,
  getGuildVoiceRoom,
  getMyGuilds,
  listGuildMembers,
  publishGuildPost,
  searchGuildGlobal,
  searchGuildMembers,
  setGuildPostLiked,
  type GuildPostContent,
  type GuildUploadedImage,
  type GuildWebCredential,
  uploadGuildImage,
} from '@weqbot/protocol/guild';
import { z } from 'zod/v3';
import { getAppContext } from '../../context/app_context';
import { fullModeAllowed } from '../../context/full_mode';
import { signChannelRequest } from '../../guild_turing';
import { assertAccountBinding } from '../account_binding';
import { procedure, router } from '../trpc';
import {
  guildCommentAuthor,
  guildCommentContent,
  guildCommentTime,
  guildFeedCard,
  guildSearchCard,
} from './guild_feed_card';

const domain = 'pd.qq.com';
const guildAvatarOrigin = 'https://groupprohead.gtimg.cn';

function guildAvatarUrl(guildId: string, guildIcon?: unknown): string {
  const url = typeof guildIcon === 'string' ? URL.parse(guildIcon) : null;
  if (url?.origin === guildAvatarOrigin && !url.username && !url.password) return url.href;
  return /^\d+$/.test(guildId) ? `${guildAvatarOrigin}/${guildId}/100` : '';
}

let legacyTicketStore:
  | {
      read(configId: string, uin: string): Promise<string | undefined>;
      discard(configId: string, pskey: string): Promise<void>;
    }
  | undefined;

/** 仅桌面端有旧频道 WebView 的 Cookie 分区。 */
export function setLegacyGuildTicketStore(store: typeof legacyTicketStore): void {
  legacyTicketStore = store;
}

const source = z.object({
  expectedAccountUin: z.string().regex(/^\d+$/),
  expectedAccountConfigId: z.string().min(1),
});
const guild = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const id = z.string().regex(/^\d{1,24}$/);
/** 频道的帖子与评论 ID 都是带业务前缀的 base64 风格串。 */
const feedId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const commentCursor = z.object({
  attchInfo: z.string().min(1).max(32768),
});
const replyCursor = z.object({
  commentId: feedId,
  attachInfo: z.string().min(1).max(32768),
  previousIds: z.array(feedId).max(200),
});
const memberCursor = z.object({
  index: id,
  transBuf: z.string().max(32768),
});
const tab = z.enum(['hot', 'latest']);
/** 点赞和分享共用一帖的定位信息；评论接口只认数字频道 ID。 */
const postTarget = z.object({
  guildId: id,
  feedId,
  channelId: id.optional(),
  authorTinyId: id.optional(),
  /** 帖子的 Unix 秒时间戳。 */
  createTime: z
    .string()
    .regex(/^\d{1,12}$/)
    .optional(),
});
/** 频道图片上传接口比消息图宽松，但 IPC 仍限制单张体积。 */
const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const postContent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string().min(1).max(2000) }),
  z.object({
    type: z.literal('mention'),
    tinyId: id,
    nickname: z.string().min(1).max(64),
  }),
  z.object({ type: z.literal('face'), id: z.string().regex(/^\d{1,10}$/) }),
]);
/** 与 `uploadGuildImage` 的返回值一致，发帖 / 评论时原样带回。 */
const uploadedImage = z.object({
  taskId: z.string().regex(/^\d{1,24}$/),
  url: z.string().url().max(2048),
  width: z.number().int().positive().max(100_000),
  height: z.number().int().positive().max(100_000),
});
const searchCursor = z.object({
  keyword: z.string().min(1).max(64),
  sessionInfo: z.string().min(1).max(32768),
  extension: z.string().max(32768),
});
const cursor = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('global'),
    tab,
    sessionId: z.string().min(1).max(32768),
    refreshNum: z.number().int().nonnegative().max(100000),
  }),
  z.object({
    kind: z.literal('guild'),
    guild,
    channelId: id.optional(),
    sort: z.enum(['hot', 'published']),
    feedAttchInfo: z.string().min(1).max(32768),
    previousIds: z.array(z.string().max(256)).max(100),
  }),
]);

/** 回复卡片：`targetName` 是被回复者的昵称（楼中楼的层级关系）。 */
function guildReplyCard(reply: Record<string, unknown>) {
  return {
    id: String(reply.id),
    author: guildCommentAuthor(reply),
    targetName: (() => {
      const target = reply.targetUser;
      return target && typeof target === 'object'
        ? String((target as Record<string, unknown>).nick ?? '')
        : '';
    })(),
    time: guildCommentTime(reply.createTime),
    content: guildCommentContent(reply.richContents),
  };
}

function offline() {
  return new OperationError('当前账号的 QQ 未在线或未启用在线能力，无法使用 QQ 频道。', 'expected');
}

/**
 * 只放行常见位图：base64 来自渲染层，先按魔数挡掉非图片再交给上传接口。
 * 上限与界面选择保持一致（10 MiB）。
 */
function decodeImage(base64: string): Buffer {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw new Error('图片格式无效。');
  const bytes = Buffer.from(base64, 'base64');
  if (!bytes.length || bytes.length > IMAGE_MAX_BYTES)
    throw new Error('请选择不超过 10 MB 的图片。');
  const png = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const gif = bytes.subarray(0, 4).toString('latin1') === 'GIF8';
  const webp =
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WEBP';
  if (!png && !jpeg && !gif && !webp) throw new Error('图片格式无效。');
  return bytes;
}

async function read<T>(
  input: z.infer<typeof source>,
  run: (credential: GuildWebCredential) => Promise<T>,
): Promise<T> {
  assertAccountBinding(input);
  const ctx = getAppContext();
  const services = ctx.services;
  const nt = ctx.platform?.native.ntHelper;
  if (!services || !nt) throw offline();
  const { accountConfig } = services;
  const uin = input.expectedAccountUin;
  const configId = input.expectedAccountConfigId;

  const online = () => {
    if (ctx.services !== services) throw new Error('账号或数据源已切换，请重新打开频道。');
    const record = accountConfig.getRecord();
    if (!fullModeAllowed(ctx) || !record?.qqOnline || !record.qqPid) throw offline();
    return { pid: record.qqPid, tickets: record.loginPskey ?? {} };
  };

  const ticket = async () => {
    const { tickets } = online();
    if (tickets[domain]) return tickets[domain];
    const legacy = await legacyTicketStore?.read(configId, uin);
    const latest = online();
    if (latest.tickets[domain]) return latest.tickets[domain];
    if (legacy) {
      accountConfig.setLoginPskey({ ...latest.tickets, [domain]: legacy });
      return legacy;
    }
    const { pskey } = await fetchWebTokens(nt, uin, latest.pid, domain);
    const current = online();
    if (current.tickets[domain]) return current.tickets[domain];
    if (current.pid !== latest.pid || !pskey)
      throw new OperationError('未取得 QQ 频道登录票据，请确认 QQ 在线后重试。', 'unavailable');
    accountConfig.setLoginPskey({ ...current.tickets, [domain]: pskey });
    return pskey;
  };

  const discardRejected = async (pskey: string) => {
    await legacyTicketStore?.discard(configId, pskey);
    if (accountConfig.getRecord()?.loginPskey?.[domain] === pskey)
      accountConfig.clearLoginPskey(domain);
  };
  const perform = async (pskey: string) => {
    online();
    try {
      const result = await run({ uin, pskey });
      online();
      return result;
    } catch (error) {
      if (error instanceof GuildRpcError && error.retcode === 4003) {
        await discardRejected(pskey);
        throw new OperationError('QQ 频道登录票据已失效，请重试。', 'unavailable', {
          cause: error,
        });
      }
      throw error;
    }
  };
  const pskey = await ticket();
  try {
    return await perform(pskey);
  } catch (error) {
    if (!(error instanceof OperationError) || !(error.cause instanceof GuildRpcError)) throw error;
    return perform(await ticket());
  }
}

export const guildRouter = router({
  memberships: procedure.input(source).query(({ input }) =>
    read(input, async (credential) => {
      let memberships: Awaited<ReturnType<typeof getMyGuilds>>;
      try {
        memberships = await getMyGuilds(credential);
      } catch (error) {
        // 首页的 SSR 在未登录时也返回 200。先让 RPC 确认票据状态。
        if (!(error instanceof Error) || !('kind' in error) || error.kind !== 'decode') throw error;
        await getGuildDynamicPage(credential, 'hot');
        throw error;
      }
      return memberships.map(({ guildId, guildName, guildNum, guildIcon }) => ({
        id: guildId,
        name: guildName,
        number: typeof guildNum === 'string' && guildNum ? guildNum : guildId,
        avatarUrl: guildAvatarUrl(guildId, guildIcon),
      }));
    }),
  ),
  info: procedure.input(source.extend({ guild })).query(({ input }) =>
    read(input, async (credential) => {
      const info = await getGuildInfo(credential, input.guild);
      return {
        id: info.guildId,
        number: info.guildNumber || input.guild,
        name: info.name,
        avatarUrl: guildAvatarUrl(info.guildId),
        profile: info.profile,
        channels: info.channels
          .filter(({ channelId }) => channelId !== info.defaultPostChannelId)
          .map(({ channelId, name, type }) => ({ id: channelId, name, type })),
        categories: [...info.categories, ...(info.uncategorized ? [info.uncategorized] : [])].map(
          ({ categoryId, name, channelIds }) => ({ id: categoryId, name, channelIds }),
        ),
      };
    }),
  ),
  feed: procedure
    .input(
      source.extend({
        guild: guild.optional(),
        channelId: id.optional(),
        tab,
        cursor: cursor.nullish(),
      }),
    )
    .query(({ input }) =>
      read(input, async (credential) => {
        const { guild, channelId, tab, cursor } = input;
        if (guild) {
          if (cursor && cursor.kind !== 'guild') throw new Error('频道帖子分页已变化，请刷新。');
          const page = await getGuildFeedPage(credential, guild, {
            ...(channelId ? { channelId } : {}),
            sort: channelId || tab === 'latest' ? 'published' : 'hot',
            ...(cursor ? { cursor: { ...cursor, channelId: cursor.channelId } } : {}),
          });
          return {
            items: page.items.map((post) => guildFeedCard(post, guild)),
            next:
              page.next && page.next.sort !== 'replied'
                ? { kind: 'guild' as const, ...page.next, sort: page.next.sort }
                : null,
          };
        }
        if (cursor && cursor.kind !== 'global') throw new Error('频道动态分页已变化，请刷新。');
        const page = await getGuildDynamicPage(credential, tab, cursor ?? undefined);
        return {
          items: page.items.flatMap(({ feed }) => (feed ? [guildFeedCard(feed)] : [])),
          next: page.next ? { kind: 'global' as const, ...page.next } : null,
        };
      }),
    ),
  /** 顶层评论与每条评论随附的首批回复；更多回复走 `replies`。 */
  comments: procedure
    .input(source.extend({ guild: id, feed: feedId, cursor: commentCursor.nullish() }))
    .query(({ input }) =>
      read(input, async (credential) => {
        const post = { guildId: input.guild, feedId: input.feed };
        const page = await getGuildPostCommentPage(
          credential,
          post,
          input.cursor ? { ...post, attchInfo: input.cursor.attchInfo } : undefined,
        );
        return {
          total: page.totalCount,
          items: page.items.map((comment) => ({
            id: comment.id,
            author: guildCommentAuthor(comment.raw),
            time: guildCommentTime(comment.raw.createTime),
            content: guildCommentContent(comment.raw.richContents),
            replyCount: comment.replyCount,
            replies: comment.replies.map(guildReplyCard),
            nextReply: comment.nextReplyPage
              ? {
                  commentId: comment.nextReplyPage.commentId,
                  attachInfo: comment.nextReplyPage.attachInfo,
                  previousIds: [...comment.nextReplyPage.previousIds],
                }
              : null,
          })),
          next: page.next ? { attchInfo: page.next.attchInfo } : null,
        };
      }),
    ),
  replies: procedure
    .input(source.extend({ guild: id, feed: feedId, cursor: replyCursor }))
    .query(({ input }) =>
      read(input, async (credential) => {
        const page = await getGuildPostReplyPage(
          credential,
          { guildId: input.guild, feedId: input.feed },
          { guildId: input.guild, feedId: input.feed, ...input.cursor },
        );
        return {
          total: page.totalCount,
          items: page.items.map(guildReplyCard),
          next: page.next
            ? {
                commentId: page.next.commentId,
                attachInfo: page.next.attachInfo,
                previousIds: [...page.next.previousIds],
              }
            : null,
        };
      }),
    ),
  /**
   * 文字子频道的消息流。`guild` 必须是频道短号或内部 ID，`channelId` 是数字
   * 子频道 ID；游标只在往前翻时传入 `endSeq`。
   */
  messages: procedure
    .input(
      source.extend({
        guild,
        channelId: id,
        cursor: z.object({ endSeq: z.string().regex(/^\d{1,24}$/) }).nullish(),
      }),
    )
    .query(({ input }) =>
      read(input, async (credential) => {
        const page = await getGuildMessages(
          credential,
          { guild: input.guild, channelId: input.channelId },
          input.cursor ?? undefined,
        );
        return { items: page.items, next: page.next };
      }),
    ),
  /** 帖子点赞 / 取消点赞。 */
  like: procedure
    .input(source.extend({ target: postTarget, liked: z.boolean() }))
    .mutation(async ({ input }) => {
      await read(input, (credential) => setGuildPostLiked(credential, input.target, input.liked));
      return { feedId: input.target.feedId, liked: input.liked };
    }),
  /** 帖子分享短链，供「分享链接」直接复制。 */
  share: procedure.input(source.extend({ target: postTarget })).query(async ({ input }) => ({
    url: await read(input, (credential) => getGuildPostShareUrl(credential, input.target)),
  })),
  /** 频道成员浏览器，保留对应子频道的身份组和续页游标。 */
  memberPage: procedure
    .input(source.extend({ guild: id, channelId: id.optional(), cursor: memberCursor.nullish() }))
    .query(({ input }) =>
      read(input, (credential) =>
        getGuildMemberPage(
          credential,
          { guildId: input.guild, channelId: input.channelId },
          input.cursor ?? undefined,
        ),
      ),
    ),
  /** 发帖面板的 @ 候选：无关键词取成员首页，有关键词走成员搜索。 */
  members: procedure
    .input(
      source.extend({
        guild: id,
        keyword: z.string().trim().max(32).optional(),
      }),
    )
    .query(({ input }) =>
      read(input, async (credential) => {
        const keyword = input.keyword?.trim();
        if (keyword) {
          try {
            return { items: await searchGuildMembers(credential, input.guild, keyword) };
          } catch (error) {
            // 搜索接口在部分频道不可用，退回已拉取的成员名过滤。
            if (!(error instanceof GuildRpcError)) throw error;
          }
        }
        const items = await listGuildMembers(credential, input.guild);
        const matched = keyword
          ? items.filter((member) => member.name.toLowerCase().includes(keyword.toLowerCase()))
          : items;
        return { items: matched };
      }),
    ),
  /** 上传一张帖子 / 评论图片，返回可直接提交的图片引用。 */
  uploadImage: procedure
    .input(
      source.extend({
        guild: id,
        base64: z
          .string()
          .min(1)
          .max(14 * 1024 * 1024),
      }),
    )
    .mutation(async ({ input }) =>
      read(input, (credential) =>
        uploadGuildImage(credential, input.guild, decodeImage(input.base64)),
      ),
    ),
  /**
   * 发布帖子。作者 tinyId 由服务端按当前票据读取，不信任渲染层传入的身份；
   * 子频道缺省时交给协议选频道的默认发帖子频道。
   */
  post: procedure
    .input(
      source.extend({
        guild: id,
        channelId: id.optional(),
        contents: z.array(postContent).max(100).default([]),
        images: z.array(uploadedImage).max(9).default([]),
        aiDeclaration: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input }) =>
      read(input, async (credential) => {
        const author = await getGuildCurrentUserInfo(credential, input.guild);
        const result = await publishGuildPost(
          credential,
          {
            guildId: input.guild,
            ...(input.channelId ? { channelId: input.channelId } : {}),
            authorTinyId: author.tinyId,
            contents: input.contents as GuildPostContent[],
            images: input.images as GuildUploadedImage[],
            ...(input.aiDeclaration ? { aiDeclaration: true } : {}),
          },
          { sign: ({ body }) => signChannelRequest(body) },
        );
        return { feedId: typeof result.id === 'string' ? result.id : '' };
      }),
    ),
  /** 发一条顶层评论；帖子详情里的登录用户由协议自己取。 */
  comment: procedure
    .input(
      source.extend({
        ...postTarget.shape,
        contents: z.array(postContent).max(50).default([]),
        images: z.array(uploadedImage).max(1).default([]),
      }),
    )
    .mutation(async ({ input }) => {
      const target = {
        guildId: input.guildId,
        feedId: input.feedId,
        ...(input.channelId ? { channelId: input.channelId } : {}),
        ...(input.authorTinyId ? { authorTinyId: input.authorTinyId } : {}),
        ...(input.createTime ? { createTime: input.createTime } : {}),
      };
      return read(input, async (credential) => {
        const detail = await getGuildPostDetail(credential, target);
        const result = await createGuildPostComment(
          credential,
          detail,
          {
            contents: input.contents as GuildPostContent[],
            images: input.images as GuildUploadedImage[],
          },
          { sign: ({ body }) => signChannelRequest(body) },
        );
        return { id: typeof result.id === 'string' ? result.id : '' };
      });
    }),
  /** 频道全局搜索（帖子、频道和用户混排），续页用上一页的游标。 */
  search: procedure
    .input(
      source.extend({
        keyword: z.string().trim().min(1).max(64),
        cursor: searchCursor.nullish(),
      }),
    )
    .query(({ input }) =>
      read(input, async (credential) => {
        const page = await searchGuildGlobal(credential, input.keyword, input.cursor ?? undefined);
        return {
          items: page.items.map((item, index) => guildSearchCard(item, index)),
          next: page.next,
        };
      }),
    ),
  /** 语音子频道的只读成员面板：在线成员与麦克风/摄像头/屏幕共享状态。 */
  voice: procedure
    .input(source.extend({ guild, channelId: id }))
    .query(({ input }) =>
      read(input, (credential) =>
        getGuildVoiceRoom(credential, { guild: input.guild, channelId: input.channelId }),
      ),
    ),
});
