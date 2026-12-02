type GuildFeedSegment = { type: 'text' | 'mention'; text: string } | { type: 'emoji'; id: number };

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

function content(value: unknown): GuildFeedSegment[] {
  const list = record(value).contents;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry): GuildFeedSegment[] => {
    const part = record(entry);
    const user = record(record(part.at_content).user);
    const nick = string(user.nick);
    if (nick) return [{ type: 'mention', text: `@${nick}` }];
    const emoji = record(part.emoji_content);
    const emojiId = Number(emoji.id);
    if (String(emoji.type) === '1' && Number.isSafeInteger(emojiId) && emojiId >= 0)
      return [{ type: 'emoji', id: emojiId }];
    const link = record(part.url_content);
    const text = string(record(part.text_content).text) || string(link.text) || string(link.url);
    return text ? [{ type: 'text', text }] : [];
  });
}

/** 两种列表使用不同的帖子结构。只把主页需要的信息交给渲染进程。 */
export function guildFeedCard(feed: Record<string, unknown> & { id: string }, fallbackGuild = '') {
  const guild = record(feed.guild_info ?? feed.channelInfo);
  const sign = record(guild.sign);
  const poster = record(feed.poster);
  const stats = record(feed.feed_stat);
  const timestamp = Number(feed.create_time ?? feed.createTime);
  const images = Array.isArray(feed.images) ? feed.images : [feed.image];
  return {
    id: feed.id,
    title: string(feed.title) || string(record(feed.title).text),
    content: content(feed.rich_text ?? feed.contents),
    author: string(poster.nick),
    authorAvatarUrl: posterAvatar(poster),
    likeCount: count(record(feed.total_like).like_count) ?? count(stats.prefer_count),
    commentCount: count(feed.commentCount) ?? count(stats.total_comment_count),
    timestamp:
      Number.isSafeInteger(timestamp) && timestamp > 0 && timestamp < 8_640_000_000_000
        ? timestamp * 1000
        : null,
    guild:
      string(guild.guild_number) ||
      string(guild.guild_id) ||
      string(sign.guild_id) ||
      fallbackGuild,
    guildName: string(guild.guild_name),
    channelId: string(guild.channel_id) || string(sign.channel_id),
    images: images
      .flatMap((image) => {
        const item = record(image);
        const url = httpsUrl(item.url ?? item.picUrl);
        return url ? [url.href] : [];
      })
      .slice(0, 4),
  };
}
