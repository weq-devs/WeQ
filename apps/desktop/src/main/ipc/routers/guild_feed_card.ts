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
 * 频道全局搜索的一条结果。服务端只给出一棵布局树（`layout_content` 解码后的
 * `layout`），没有稳定的字段约定；这里按键名和路径做一遍容错提取，取不到就
 * 退回空串，界面据此决定是否显示摘要/图片。
 */
export interface GuildSearchCard {
  /** 列表 key：优先帖子 ID，其次频道 ID，最后用标题摘要。 */
  id: string;
  title: string;
  snippet: string;
  image: string;
  author: string;
  guildName: string;
  /** 频道短号，用于打开频道页。 */
  guildNumber: string;
  guildId: string;
  feedId: string;
  channelId: string;
}

/** 布局树里的一个字符串值，`path` 是从根到该字段的键名（已归一化）。 */
interface LayoutNode {
  path: string[];
  text: string;
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, '');
}

/** 深度优先收集布局树里的值；频道搜索结果都是小对象，限制深度和宽度防止异常结构。 */
function layoutNodes(value: unknown, path: string[], depth: number, out: LayoutNode[]): void {
  if (depth > 6 || out.length > 600) return;
  if (typeof value === 'string') {
    if (value.trim()) out.push({ path, text: value.trim() });
    return;
  }
  if (typeof value === 'number' || typeof value === 'bigint') {
    out.push({ path, text: String(value) });
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 40)) layoutNodes(item, path, depth + 1, out);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value).slice(0, 60)) {
    layoutNodes(child, [...path, normalizeKey(key)], depth + 1, out);
  }
}

/** 搜索结果里的图片只放行频道 CDN 和头像域，避免渲染任意远程图片。 */
function httpsImage(value: string): string {
  const url = httpsUrl(value);
  if (!url || url.port) return '';
  const trusted =
    url.hostname.endsWith('.qpic.cn') ||
    url.hostname.endsWith('.qlogo.cn') ||
    url.hostname === 'qqchannel-profile-1251316161.file.myqcloud.com';
  return trusted ? url.href : '';
}

/** 在布局树里按键名（可选限定父级路径）取第一个非空值。 */
function pickLayout(
  nodes: readonly LayoutNode[],
  keys: readonly string[],
  parent?: string,
): string {
  for (const key of keys) {
    const hit = nodes.find(
      (node) => node.path.at(-1) === key && (!parent || node.path.includes(parent)),
    );
    if (hit) return hit.text;
  }
  return '';
}

/** 把搜索结果布局归一成界面卡片；字段缺失时逐级降级，不猜测结构。 */
export function guildSearchCard(
  item: Record<string, unknown> & { layout: unknown },
  index: number,
): GuildSearchCard {
  const layout = record(item.layout);
  const nodes: LayoutNode[] = [];
  layoutNodes(layout.data ?? item, [], 0, nodes);
  const feedId = pickLayout(nodes, ['feedid', 'id'], 'feed');
  const guildId = pickLayout(nodes, ['guildid', 'id'], 'guild');
  const channelId = pickLayout(nodes, ['channelid', 'id'], 'channel');
  const title = pickLayout(nodes, ['feedtitle', 'posttitle', 'title', 'guildname', 'name']);
  const snippet = pickLayout(nodes, [
    'summary',
    'subtitle',
    'description',
    'desc',
    'content',
    'text',
  ]);
  const image =
    nodes.flatMap((node) => {
      const url = httpsImage(node.text);
      return url ? [url] : [];
    })[0] ?? '';
  return {
    id: feedId || guildId || `${title}:${snippet}:${index}`,
    title,
    snippet: snippet === title ? '' : snippet,
    image,
    author: pickLayout(nodes, ['authorname', 'nick', 'nickname', 'username', 'postername']),
    guildName: pickLayout(nodes, ['guildname', 'name'], 'guild'),
    guildNumber: pickLayout(nodes, ['guildnumber', 'guildnum', 'guildno']),
    guildId,
    feedId,
    channelId,
  };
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
