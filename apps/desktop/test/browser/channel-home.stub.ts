/** 频道主页、发帖与评论夹具的 tRPC 替身。 */

import { useInfiniteQuery } from '@tanstack/react-query';

const now = Date.parse('2026-12-03T10:30:00+08:00');

function picture(width: number, height: number, hue: number) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue} 70% 62%)"/><stop offset="1" stop-color="hsl(${hue + 40} 70% 38%)"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/><text x="50%" y="50%" font-size="${Math.round(Math.min(width, height) / 8)}" fill="white" text-anchor="middle" dominant-baseline="middle" font-family="sans-serif">${width}×${height}</text></svg>`;
  return { url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`, width, height };
}

const tall = picture(900, 1600, 200);
const wide = picture(1600, 900, 20);
const square = picture(1080, 1080, 130);
const panorama = picture(2400, 600, 280);
const portrait = picture(1080, 1440, 330);

type Image = ReturnType<typeof picture>;
const variant = new URLSearchParams(location.search).get('images');
/** `?images=url` 模拟协议没给宽高的图片；`legacy` 为只传地址的旧结构。 */
const image = (item: Image) =>
  variant === 'legacy' ? item.url : variant === 'url' ? { ...item, width: 0, height: 0 } : item;

let seq = 0;
function post(
  author: string,
  title: string,
  text: string,
  images: Image[],
  guildName = '天天摄影社',
): Record<string, unknown> {
  seq += 1;
  return {
    id: `feed-${seq}`,
    title: title ? [{ type: 'text', text: title }] : [],
    content: text ? [{ type: 'text', text }] : [],
    author,
    authorAvatarUrl: '',
    likeCount: seq * 7,
    commentCount: seq * 3,
    timestamp: now - seq * 47 * 60_000,
    guild: `guild${(seq % 3) + 1}`,
    guildName,
    guildId: String(1000 + (seq % 3)),
    authorTinyId: String(seq),
    channelId: '',
    images: (variant === 'legacy' ? images.slice(0, 4) : images.slice(0, 9)).map(image),
    imageCount: images.length,
  };
}

const posts = [
  post('阿青', '周末去海边拍到的日落', '竖图单张：手机直出，没有调色。', [tall]),
  post('Momo', '新键盘到了', '横图单张。', [wide], '外设研究所'),
  post('路人甲', '', '纯文字帖子，没有配图。周末有人一起去爬山吗？集合地点在地铁站 B 口。', []),
  post('小林', '两张对比', '左边是原图，右边是调色后的效果。', [portrait, square]),
  post('北北', '三连拍', '', [square, tall, wide]),
  post('Echo', '四宫格', '整理了一下这周的照片。', [square, portrait, wide, tall]),
  post('Nana', '全景', '超宽全景单张。', [panorama]),
  post('阿青', '方图', '', [square]),
  post(
    'Echo',
    '十二张',
    '超过九张时只展示前九张。',
    Array.from({ length: 12 }, (_, index) =>
      picture(index % 2 ? 1080 : 1440, index % 3 ? 1080 : 1920, index * 30),
    ),
  ),
];

const memberships = [
  { id: '1001', name: '天天摄影社', number: 'guild1', avatarUrl: '' },
  { id: '1002', name: '外设研究所', number: 'guild2', avatarUrl: '' },
  { id: '1003', name: '一个名字特别特别长的读书分享频道', number: 'guild3', avatarUrl: '' },
];
const forum = { id: '2001', name: '摄影论坛', type: 7 };

const memberCursor = { index: '3', transBuf: 'fixture' };
const firstMembers = [
  { tinyId: '1', name: '阿青', avatarUrl: '', identity: { kind: 'owner', name: '频道主' } },
  { tinyId: '2', name: '北北', avatarUrl: '', identity: { kind: 'admin', name: '管理员' } },
  { tinyId: '3', name: '小林', avatarUrl: '', identity: { kind: 'custom', name: '摄影师' } },
  ...Array.from({ length: 12 }, (_, index) => ({
    tinyId: String(index + 10),
    name: `摄影社成员 ${index + 1}`,
    avatarUrl: '',
    identity: { kind: 'member', name: '普通成员' },
  })),
];
const memberPages = [
  { items: firstMembers, next: memberCursor },
  {
    items: [
      firstMembers[0]!,
      { tinyId: '4', name: '小季', avatarUrl: '', identity: { kind: 'member', name: '普通成员' } },
    ],
    next: null,
  },
];
let nextPageFailed = false;

function query<T>(data: T) {
  return {
    data,
    isInitialLoading: false,
    isError: false,
    isSuccess: true,
    isFetching: false,
    error: null,
    refetch: async () => undefined,
  };
}

function captureWrite(kind: 'post' | 'comment') {
  return async ({ contents }: { contents: unknown }) => {
    window.dispatchEvent(new CustomEvent('weq-test-guild-write', { detail: { kind, contents } }));
  };
}

export const client = {
  app: { openExternal: { mutate: async () => undefined } },
  account: {
    guild: { post: { mutate: captureWrite('post') }, comment: { mutate: captureWrite('comment') } },
  },
};

export const trpc = {
  useUtils: () => ({ account: { guild: { feed: { setInfiniteData: () => undefined } } } }),
  account: {
    getSystemFaces: { useQuery: () => query([{ id: 74, desc: '太阳', emojiType: 1 }]) },
    guild: {
      memberships: { useQuery: () => query(memberships) },
      info: {
        useQuery: ({ guild }: { guild: string }) => {
          const membership = memberships.find(({ number }) => number === guild);
          return query(membership && { ...membership, channels: [forum], categories: [] });
        },
      },
      members: {
        useQuery: () => query({ items: [{ tinyId: '100', name: '阿青', avatarUrl: '' }] }),
      },
      memberPage: {
        useInfiniteQuery: (
          input: { guild: string; channelId?: string },
          options: {
            getNextPageParam: (page: (typeof memberPages)[number]) => unknown;
            retry: false;
          },
        ) =>
          useInfiniteQuery({
            ...options,
            queryKey: ['memberPage', input],
            queryFn: async ({ pageParam }) => {
              if (!pageParam) return memberPages[0]!;
              if (!nextPageFailed) {
                nextPageFailed = true;
                throw new Error('分页读取失败');
              }
              return memberPages[1]!;
            },
          }),
      },
      comments: { useQuery: () => query({ items: [], total: 0, next: null }) },
      voice: { useQuery: () => query(undefined) },
      search: { useInfiniteQuery: () => query(undefined) },
      messages: {
        useInfiniteQuery: () => ({
          ...query(undefined),
          hasNextPage: false,
          isFetchingNextPage: false,
          fetchNextPage: async () => undefined,
        }),
      },
      feed: {
        useInfiniteQuery: () => ({
          ...query({ pages: [{ items: posts, next: { kind: 'global' } }], pageParams: [null] }),
          hasNextPage: true,
          isFetchingNextPage: false,
          fetchNextPage: async () => undefined,
        }),
      },
    },
  },
};
