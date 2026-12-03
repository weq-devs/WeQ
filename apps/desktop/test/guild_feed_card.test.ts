import { describe, expect, it } from 'vitest';
import { guildFeedCard } from '../src/main/ipc/routers/guild_feed_card';

const picture = (index: number) => `https://channel.qpic.cn/psc?/channel/synthetic-${index}`;

describe('guildFeedCard', () => {
  it('保留图片宽高，去重后最多交给界面九张并给出总数', () => {
    const card = guildFeedCard({
      id: 'feed-1',
      poster: { nick: '合成作者', icon: { iconUrl: 'https://thirdqq.qlogo.cn/g?b=sdk&nk=1' } },
      images: [
        { picUrl: picture(0), width: 900, height: '1600' },
        { picUrl: picture(0), width: 900, height: 1600 },
        ...Array.from({ length: 10 }, (_, index) => ({ picUrl: picture(index + 1) })),
        { picUrl: 'http://channel.qpic.cn/insecure', width: 1, height: 1 },
      ],
    });
    expect(card.author).toBe('合成作者');
    expect(card.authorAvatarUrl).toBe('https://thirdqq.qlogo.cn/g?b=sdk&nk=1');
    expect(card.imageCount).toBe(11);
    expect(card.images).toHaveLength(9);
    expect(card.images[0]).toEqual({ url: picture(0), width: 900, height: 1600 });
    expect(card.images[1]).toEqual({ url: picture(1), width: 0, height: 0 });
  });

  it('全局动态的单张图片与缺失头像按空值兜底', () => {
    const card = guildFeedCard({
      id: 'feed-2',
      poster: { nick: '合成作者', icon: { iconUrl: 'javascript:alert(1)' } },
      image: { url: picture(1), img_width: 1080, img_height: 1080 },
    });
    expect(card.authorAvatarUrl).toBe('');
    expect(card.images).toEqual([{ url: picture(1), width: 1080, height: 1080 }]);
    expect(card.imageCount).toBe(1);
  });

  it('首页动态的频道短号先从 base64 解出，解不出时退回内部 ID', () => {
    const encoded = Buffer.from('sample9x01').toString('base64');
    const dynamic = (guild_number: string) =>
      guildFeedCard({
        id: 'feed-3',
        guild_info: { guild_number, guild_id: '1001', guild_name: '合成频道', channel_id: '2002' },
      });
    expect(dynamic(encoded)).toMatchObject({ guild: 'sample9x01', guildId: '1001' });
    expect(dynamic('not base64!').guild).toBe('1001');
    expect(dynamic(Buffer.from('含空格 的值').toString('base64')).guild).toBe('1001');
  });

  it('频道内帖子沿用当前频道的短号', () => {
    const card = guildFeedCard(
      {
        id: 'feed-4',
        channelInfo: { guild_number: 'other', sign: { guild_id: '1001', channel_id: '2002' } },
      },
      'sample9x01',
    );
    expect(card).toMatchObject({ guild: 'sample9x01', guildId: '1001', channelId: '2002' });
  });
});
