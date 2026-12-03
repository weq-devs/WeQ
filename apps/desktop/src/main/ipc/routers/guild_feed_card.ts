type GuildFeedSegment = { type: 'text' | 'mention'; text: string } | { type: 'emoji'; id: number };
/** 评论正文在帖子片段之外还能带图片（含自定义表情）。 */
export type GuildCommentSegment = GuildFeedSegment | { type: 'image'; url: string };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function string(value: unknown) {
  return typeof value === 'string' ? value : '';
}

function count(value: unknown): number | null {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** 图片宽高可能是数字或数字字符串；缺失时为 0，由界面按方图兜底。 */
function size(value: unknown): number {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

/** 主页最多展示 9 张，其余以总数提示。 */
const MAX_FEED_IMAGES = 9;

/**
 * 首页动态的 `guild_info.guild_number` 是 base64 编码的频道短号，官网解码后才拼链接；
 * 原样放进 `/g/` 会被当成不存在的频道。解不出合法短号时返回空串。
 */
function decodedGuildNumber(value: unknown): string {
  const text = string(value);
  const bytes = Buffer.from(text, 'base64');
  const number = bytes.toString('utf8');
  return bytes.toString('base64') === text && /^[A-Za-z0-9_-]{1,128}$/.test(number) ? number : '';
}

function httpsUrl(value: unknown): URL | null {
  if (typeof value !== 'string') return null;
  const url = URL.parse(value);
  return url?.protocol === 'https:' && !url.username && !url.password ? url : null;
}

function posterAvatar(poster: Record<string, unknown>): string {
  const icon = record(poster.icon);
  for (const candidate of [poster.avatar, icon.iconUrl, icon.iconUrl100, icon.iconUrl40]) {
    const url = httpsUrl(candidate);
    if (
      url &&
      !url.port &&
      (url.hostname.endsWith('.qlogo.cn') ||
        url.hostname === 'qqchannel-profile-1251316161.file.myqcloud.com')
    ) {
      return url.href;
    }
  }
  return '';
}

/** 评论图片与自定义表情来自频道 CDN，只放行 https 下的这两个域。 */
function guildMediaUrl(value: unknown): string {
  const url = httpsUrl(value);
  if (!url || url.port || url.username || url.password) return '';
  return url.hostname === 'channel.qpic.cn' || url.hostname === 'channelr.photo.store.qq.com'
    ? url.href
    : '';
}

/**
 * 帖子和评论的富文本有时直接给片段数组，有时包一层 `{ contents: [...] }`；
 * 标题也一样，纯字符串的老结构仍要兼容。
 */
function segmentList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  const list = record(value).contents;
  return Array.isArray(list) ? list : [];
}

function segments(value: unknown): GuildFeedSegment[] {
  if (typeof value === 'string') return value ? [{ type: 'text', text: value }] : [];
  return segmentList(value).flatMap((entry): GuildFeedSegment[] => {
    const part = record(entry);
    const user = record(record(part.at_content).user);
    const nick = string(user.nick);
    if (nick) return [{ type: 'mention', text: `@${nick}` }];
    const emoji = record(part.emoji_content);
    const emojiId = Number(emoji.id);
    if (String(emoji.type) === '1' && Number.isSafeInteger(emojiId) && emojiId >= 0)
      return [{ type: 'emoji', id: emojiId }];
    const link = record(part.url_content);
    const text =
      string(record(part.text_content).text) ||
      string(link.displayText) ||
      string(link.text) ||
      string(link.url);
    return text ? [{ type: 'text', text }] : [];
  });
}

/** 评论与回复正文：文字、@、系统表情之外再取图片和自定义表情。 */
export function guildCommentContent(value: unknown): GuildCommentSegment[] {
  const rich = record(value);
  const result: GuildCommentSegment[] = segments(value);
  const images: GuildCommentSegment[] = [];
  const sticker = record(rich.sticker).custom_face;
  const stickerUrl = guildMediaUrl(record(sticker).origin_image_url);
  if (stickerUrl) images.push({ type: 'image', url: stickerUrl });
  if (Array.isArray(rich.images)) {
    for (const image of rich.images) {
      const url = guildMediaUrl(record(image).picUrl);
      if (url) images.push({ type: 'image', url });
    }
  }
  return result.length ? [...result, ...images] : images;
}

/** 评论/回复作者信息；频道把昵称和头像放在 `postUser`。 */
export function guildCommentAuthor(row: Record<string, unknown>) {
  const user = record(row.postUser);
  return {
    id: string(user.id),
    name: string(user.nick),
    avatarUrl: posterAvatar(user),
  };
}

export function guildCommentTime(value: unknown): number | null {
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) && seconds > 0 && seconds < 8_640_000_000
    ? seconds * 1000
    : null;
}

/**
 * 两种列表使用不同的帖子结构。只把主页需要的信息交给渲染进程。
 * 频道内列表传入当前频道的短号或 ID，帖子都属于它。
 */
export function guildFeedCard(feed: Record<string, unknown> & { id: string }, currentGuild = '') {
  const guild = record(feed.guild_info ?? feed.channelInfo);
  const sign = record(guild.sign);
  const poster = record(feed.poster);
  const stats = record(feed.feed_stat);
  const timestamp = Number(feed.create_time ?? feed.createTime);
  const seen = new Set<string>();
  const images = (Array.isArray(feed.images) ? feed.images : [feed.image]).flatMap((image) => {
    const item = record(image);
    const url = httpsUrl(item.url ?? item.picUrl)?.href;
    if (!url || seen.has(url)) return [];
    seen.add(url);
    return [
      {
        url,
        width: size(item.width ?? item.img_width),
        height: size(item.height ?? item.img_height),
      },
    ];
  });
  return {
    id: feed.id,
    /** 标题也是富文本（可含表情和 @），纯字符串的老结构退化成单个文字片段。 */
    title: segments(feed.title),
    content: segments(feed.rich_text ?? feed.contents),
    author: string(poster.nick),
    authorAvatarUrl: posterAvatar(poster),
    likeCount: count(record(feed.total_like).like_count) ?? count(stats.prefer_count),
    commentCount: count(feed.commentCount) ?? count(stats.total_comment_count),
    timestamp:
      Number.isSafeInteger(timestamp) && timestamp > 0 && timestamp < 8_640_000_000_000
        ? timestamp * 1000
        : null,
    guild:
      currentGuild ||
      (feed.guild_info ? decodedGuildNumber(guild.guild_number) : string(guild.guild_number)) ||
      string(guild.guild_id) ||
      string(sign.guild_id),
    guildName: string(guild.guild_name),
    /** 内部频道 ID：评论接口只认数字 ID，不能用 base64 的频道短号。 */
    guildId: string(sign.guild_id) || string(guild.guild_id),
    /** 帖子作者 tinyId（`poster.id`），详情与评论接口会带上。 */
    authorTinyId: string(poster.id) || string(poster.tiny_id),
    channelId: string(guild.channel_id) || string(sign.channel_id),
    images: images.slice(0, MAX_FEED_IMAGES),
    imageCount: images.length,
  };
}
