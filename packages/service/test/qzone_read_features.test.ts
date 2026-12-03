import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import { GetQzoneFeedMediaDetail } from '@weqbot/protocol';
import { qzonePaginationLimiter as protocolPaginationLimiter } from '@weqbot/protocol/web';
import { WebQueryService } from '../src/account/web';
import { WebCredentialProvider } from '../src/account/web/credential';
import { getQzoneFeeds, mapMsgList } from '../src/account/web/qzone';
import { DEFAULT_QZONE_PAGINATION, qzonePaginationLimiter } from '../src/common/qzone_pagination';
import {
  fetchQzonePostDetail,
  fetchQzonePostImages,
  parseQzonePostDetail,
  parseQzonePostImages,
  supplementQzonePostDetail,
} from '../src/account/web/qzone_detail';
import {
  fetchQzoneRelated,
  fetchQzoneMemories,
  parseQzoneRecall,
} from '../src/account/web/qzone_recall';
import {
  getQzoneAlbumDetail,
  getQzoneAlbumPage,
  parseQzoneAlbumPage,
} from '../src/account/web/qzone_album';

const cred = { uin: '10001', skey: 'synthetic', pskey: 'synthetic' };
const paginationLimiters = [protocolPaginationLimiter, qzonePaginationLimiter];
beforeAll(() => {
  for (const limiter of paginationLimiters) limiter.configure({ windowSeconds: 10, maxPages: 100 });
});
afterAll(() => {
  for (const limiter of paginationLimiters) limiter.configure(DEFAULT_QZONE_PAGINATION);
});
const jsonp = (value: unknown) => `_Callback(${JSON.stringify(value)});`;
function mockBody(value: unknown) {
  const fetch = vi.fn(async (_url: string) => new Response(jsonp(value)));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
function detailService() {
  vi.spyOn(WebCredentialProvider.prototype, 'forDomain').mockResolvedValue(cred);
  return new WebQueryService(
    { ptFetchCredentials: vi.fn(), sendPacket: vi.fn() },
    { context: { uin: '10001' } } as unknown as AccountSession,
    () => 1,
  );
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('post completion', () => {
  it.each(['2026年11月04日', '前天10:05'])(
    '保留原帖接口给出的时间文字 %s，不借用转发者时间',
    (label) => {
      const raw = {
        tid: 'forward',
        created_time: 1794000000,
        rt_tid: 'original',
        rt_createTime: label,
      };
      expect(mapMsgList({ msglist: [raw] }).list[0]?.repost).toMatchObject({ timeLabel: label });
      expect(
        parseQzonePostDetail(jsonp({ code: 0, content: '', ...raw }), '10001', 'forward').repost,
      ).toMatchObject({ timeLabel: label });
      expect(
        mapMsgList({ msglist: [{ ...raw, rt_createTime: undefined }] }).list[0]?.repost,
      ).not.toHaveProperty('timeLabel');
    },
  );
  it('Web 已返回完整正文时不调用原生请求', async () => {
    const service = detailService();
    const native = vi
      .spyOn(GetQzoneFeedMediaDetail, 'invokeDetail')
      .mockImplementation(() => new Promise(() => {}));
    mockBody({ code: 0, content: '完整正文', has_more_con: 0 });
    expect(
      (await service.getQzonePostDetail('10001', 'post', undefined, undefined, 123)).content,
    ).toBe('完整正文');
    expect(native).not.toHaveBeenCalled();
  });
  it('Web 尚未结束时不启动原生，确认截断后才补充', async () => {
    const service = detailService();
    const native = vi
      .spyOn(GetQzoneFeedMediaDetail, 'invokeDetail')
      .mockResolvedValue({ mediaTypes: [], content: '原生补充的正文' });
    let finish!: (response: Response) => void;
    const fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetch);
    const task = service.getQzonePostDetail('10001', 'post', undefined, undefined, 123);
    try {
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
      expect(native).not.toHaveBeenCalled();
    } finally {
      finish(new Response(jsonp({ code: 0, content: '片段', has_more_con: 1 })));
      await task;
    }
    expect(await task).toMatchObject({
      content: '原生补充的正文',
      contentSource: 'native',
      contentComplete: false,
    });
    expect(native).toHaveBeenCalledOnce();
  });
  it('Web 失败后才回退原生，并保留未知完整性', async () => {
    const service = detailService();
    const native = vi
      .spyOn(GetQzoneFeedMediaDetail, 'invokeDetail')
      .mockResolvedValue({ mediaTypes: [], content: '原生正文' });
    const fetch = mockBody({ code: -1 });
    expect(
      await service.getQzonePostDetail('10001', 'post', undefined, undefined, 123),
    ).toMatchObject({ content: '原生正文', contentSource: 'native', contentComplete: false });
    expect(fetch).toHaveBeenCalledOnce();
    expect(native).toHaveBeenCalledOnce();
  });
  it('Web 全文未返回截断标记时直接采用，不请求原生也不认定显式完整', async () => {
    const service = detailService();
    const native = vi.spyOn(GetQzoneFeedMediaDetail, 'invokeDetail').mockResolvedValue({
      mediaTypes: [],
      content: '编码不同而更长的原生正文',
    });
    const body = '全文 @{uin:10002,nick:QQ}';
    mockBody({ code: 0, content: body, rt_has_more_con: 0 });
    expect(
      await service.getQzonePostDetail('10001', 'post', undefined, undefined, 123, 4),
    ).toMatchObject({ content: body, contentHasMore: false, contentComplete: false });
    expect(native).not.toHaveBeenCalled();
  });
  it.each(['', '片段'])('详情省略标记且正文退回 %j 时读取原生补充', async (content) => {
    const service = detailService();
    const native = vi.spyOn(GetQzoneFeedMediaDetail, 'invokeDetail').mockResolvedValue({
      mediaTypes: [],
      content: '原生补充的正文',
    });
    mockBody({ code: 0, content, rt_has_more_con: 0 });
    expect(
      await service.getQzonePostDetail('10001', 'post', undefined, undefined, 123, 5),
    ).toMatchObject({
      content: '原生补充的正文',
      contentSource: 'native',
      contentHasMore: null,
      contentComplete: false,
    });
    expect(native).toHaveBeenCalledOnce();
    expect(
      await service.getQzonePostDetail('10001', 'post', undefined, undefined, undefined, 5),
    ).toMatchObject({ content, contentHasMore: null });
  });
  it('原生回退失败保留 Web 已读正文；双方失败保留原 Web 错误', async () => {
    const service = detailService();
    const native = vi
      .spyOn(GetQzoneFeedMediaDetail, 'invokeDetail')
      .mockRejectedValue(new Error('synthetic native failure'));
    mockBody({ code: 0, content: '已读片段', has_more_con: 1 });
    expect(
      await service.getQzonePostDetail('10001', 'post', undefined, undefined, 123),
    ).toMatchObject({ content: '已读片段', contentHasMore: true });
    mockBody({ code: -1 });
    await expect(
      service.getQzonePostDetail('10001', 'post', undefined, undefined, 123),
    ).rejects.toThrow('暂时无法补全这条说说');
    expect(native).toHaveBeenCalledOnce();
  });
  it.each([undefined, 0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    '缺少有效时间定位 %s 不尝试原生回退',
    async (time) => {
      const service = detailService();
      const native = vi.spyOn(GetQzoneFeedMediaDetail, 'invokeDetail');
      mockBody({ code: 0, content: '片段', has_more_con: 1 });
      expect(
        (await service.getQzonePostDetail('10001', 'post', undefined, undefined, time)).content,
      ).toBe('片段');
      expect(native).not.toHaveBeenCalled();
    },
  );
  it('Web 读取被取消时不发起原生回退', async () => {
    const service = detailService();
    const native = vi.spyOn(GetQzoneFeedMediaDetail, 'invokeDetail');
    const fetch = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', fetch);
    const controller = new AbortController();
    const task = service.getQzonePostDetail('10001', 'post', controller.signal, undefined, 123);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    controller.abort(new Error('synthetic cancellation'));
    await expect(task).rejects.toThrow();
    expect(native).not.toHaveBeenCalled();
  });
  it('已取消的详情读取不取票、不发 HTTP 或原生请求', async () => {
    const service = detailService();
    const credentials = vi.spyOn(WebCredentialProvider.prototype, 'forDomain');
    const native = vi.spyOn(GetQzoneFeedMediaDetail, 'invokeDetail');
    const fetch = mockBody({ code: 0, content: '完整', has_more_con: 0 });
    const controller = new AbortController();
    controller.abort();
    await expect(
      service.getQzonePostDetail('10001', 'post', controller.signal, undefined, 123),
    ).rejects.toThrow();
    expect(credentials).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(native).not.toHaveBeenCalled();
  });
  it('已确认完整的 Web 正文优先，不用更长的旧原生片段覆盖', () => {
    const web = parseQzonePostDetail(
      jsonp({ code: 0, content: '完整', has_more_con: 0 }),
      '10001',
      'post',
    );
    expect(
      supplementQzonePostDetail(web, { mediaTypes: [], content: '更长但可能过期的原生文本' }),
    ).toBe(web);
  });
  it('截断或 Web 失败时采用更长原生正文，但不伪造完整性和整帖元数据', () => {
    const web = parseQzonePostDetail(
      jsonp({ code: 0, content: '片段', has_more_con: 1 }),
      '10001',
      'post',
    );
    expect(
      supplementQzonePostDetail(web, { mediaTypes: [], content: '已补充的正文片段' }),
    ).toMatchObject({
      content: '已补充的正文片段',
      contentSource: 'native',
      contentHasMore: null,
      contentComplete: false,
    });
    expect(supplementQzonePostDetail(null, { mediaTypes: [], content: '原生正文' })).toMatchObject({
      post: null,
      content: '原生正文',
      contentComplete: false,
    });
    expect(supplementQzonePostDetail(web, { mediaTypes: [], content: '短' })).toBe(web);
    expect(supplementQzonePostDetail(null, { mediaTypes: [] })).toBeNull();
  });
  it('provides a full visible post for related activity without exposing native wire fields', () => {
    const result = parseQzonePostDetail(
      jsonp({
        code: 0,
        uin: '10002',
        tid: 'synthetic',
        content: '全文',
        created_time: 123,
        cmtnum: 4,
        pic: [{ url3: 'https://a.qpic.cn/own.png' }],
        rt_tid: 'original',
        rt_uin: '10003',
        rt_con: '转发原文',
        rt_pic: [{ url3: 'https://a.qpic.cn/original.png' }],
        voice: [{ private: 'wire' }],
      }),
      '10002',
      'synthetic',
    );
    expect(result.post).toMatchObject({
      tid: 'synthetic',
      content: '全文',
      time: 123,
      commentNum: 4,
      images: ['https://a.qpic.cn/own.png'],
      repost: {
        tid: 'original',
        uin: '10003',
        content: '转发原文',
        images: ['https://a.qpic.cn/original.png'],
      },
    });
    expect(result.post).not.toHaveProperty('nativeMedia');
  });
  it('retains explicit truncation and declared image totals', () => {
    expect(
      mapMsgList({
        msglist: [
          {
            tid: 'synthetic',
            has_more_con: 1,
            pictotal: 12,
            rt_tid: 'original',
            rt_has_more_con: 1,
          },
        ],
      }).list[0],
    ).toMatchObject({ contentTruncated: true, imageTotal: 12, repost: { contentTruncated: true } });
    expect(mapMsgList({ msglist: [{ tid: 'synthetic' }] }).list[0]).toMatchObject({
      contentTruncated: false,
      imageTotal: null,
    });
  });
  it('does not count a top-level video as a returned pic entry', () => {
    expect(
      mapMsgList({
        msglist: [
          {
            tid: 'synthetic',
            pictotal: 2,
            pic: [{ url3: 'https://a.qpic.cn/a' }],
            video: [{ url3: 'https://a.qq.com/video.mp4' }],
          },
        ],
      }).list[0],
    ).toMatchObject({ imageTotal: 2, imageReturned: 1 });
  });
  it('保留混合照片、实况和顶层视频的原始位置，转发媒体独立计数', () => {
    const pic = [
      {},
      {
        is_video: 1,
        video_info: { url3: 'https://photovideo.photo.qq.com/live.mp4', video_id: 'live' },
      },
      { url3: 'https://a.qpic.cn/still.jpg' },
      {
        is_video: 1,
        video_info: { url3: 'https://photovideo.photo.qq.com/end.mp4', video_id: 'end' },
      },
    ];
    const post = mapMsgList({
      msglist: [
        {
          tid: 'fixture',
          pic,
          rt_tid: 'original',
          rt_pic: [...pic].reverse(),
          video: [{ url3: 'https://photovideo.photo.qq.com/top.mp4' }],
        },
      ],
    }).list[0]!;
    expect(post.images).toEqual(['https://a.qpic.cn/still.jpg']);
    expect(post.videos.map((video) => video.mediaIndex)).toEqual([0, 2, 3]);
    expect(post.repost!.videos.map((video) => video.videoId)).toEqual(['end', 'live', '']);
    expect(post.repost!.videos.map((video) => video.mediaIndex)).toEqual([0, 2, 3]);
  });
  it('requires an explicit cleared truncation flag to declare full content', () => {
    expect(
      parseQzonePostDetail(
        jsonp({ code: 0, tid: 'synthetic', uin: 10002, content: 'full', has_more_con: 0 }),
        '10002',
        'synthetic',
      ),
    ).toMatchObject({ content: 'full', contentComplete: true });
    expect(
      parseQzonePostDetail(jsonp({ code: 0, content: 'longer' }), '10002', 'synthetic'),
    ).toMatchObject({ content: 'longer', contentComplete: false });
  });
  it('separates an explicit continuation flag from missing or malformed flags', () => {
    for (const has_more_con of [true, 1, '1'])
      expect(
        parseQzonePostDetail(
          jsonp({ code: 0, content: 'partial', has_more_con }),
          '10002',
          'synthetic',
        ).contentHasMore,
      ).toBe(true);
    for (const has_more_con of [false, 0, '0'])
      expect(
        parseQzonePostDetail(
          jsonp({ code: 0, content: 'full', has_more_con }),
          '10002',
          'synthetic',
        ).contentHasMore,
      ).toBe(false);
    // 全文接口对未截断正文省略该字段；只有畸形取值才保持未知。
    expect(
      parseQzonePostDetail(jsonp({ code: 0, content: 'body' }), '10002', 'synthetic')
        .contentHasMore,
    ).toBe(false);
    for (const has_more_con of [null, '', 2, 'unknown'])
      expect(
        parseQzonePostDetail(
          jsonp({ code: 0, content: 'body', has_more_con }),
          '10002',
          'synthetic',
        ).contentHasMore,
      ).toBeNull();
    expect(
      parseQzonePostDetail(
        jsonp({ code: 0, content: 'body', rt_has_more_con: 1 }),
        '10002',
        'synthetic',
      ).repostHasMore,
    ).toBe(true);
  });
  it('rejects wrong owner/post, rejected or absent content', () => {
    for (const data of [
      { code: -10031 },
      { content: 'bad' },
      { code: 0 },
      { code: 0, tid: 'other', content: 'bad' },
      { code: 0, uin: 10003, content: 'bad' },
    ])
      expect(() => parseQzonePostDetail(jsonp(data), '10002', 'synthetic')).toThrow();
  });
  it('preserves R04 order and rejects malformed or mismatched results', () => {
    expect(
      parseQzonePostImages(jsonp({ code: 0, imageUrls: ['a', 'b', 'a'] }), '10002', 'synthetic'),
    ).toEqual(['a', 'b']);
    for (const imageUrls of [undefined, [1], ['']])
      expect(() =>
        parseQzonePostImages(jsonp({ code: 0, imageUrls }), '10002', 'synthetic'),
      ).toThrow();
    expect(() =>
      parseQzonePostImages(jsonp({ code: 0, tid: 'other', imageUrls: [] }), '10002', 'synthetic'),
    ).toThrow();
  });
  it('keeps viewer and target identities separate in R02/R04 requests', async () => {
    let fetch = mockBody({ code: 0, content: 'full', has_more_con: 0 });
    await fetchQzonePostDetail(cred, '10002', 'synthetic');
    let url = new URL(fetch.mock.calls[0]![0]);
    expect(url.pathname).toContain('emotion_cgi_msgdetail_v6');
    expect(url.searchParams.get('uin')).toBe('10002');
    expect(url.searchParams.get('hostuin')).toBe('10001');
    expect(url.searchParams.get('not_trunc_con')).toBe('1');
    fetch = mockBody({ code: 0, imageUrls: [] });
    await fetchQzonePostImages(cred, '10002', 'synthetic');
    url = new URL(fetch.mock.calls[0]![0]);
    expect(url.pathname).toContain('emotion_cgi_get_pics_v6');
    expect(url.searchParams.get('tid')).toBe('synthetic');
  });
});

describe('separate feed recipes', () => {
  it('advances echoed offsets conservatively on short pages, allowing deduplicated overlap', () => {
    const feed = { uin: 10002, key: 'event', html: '<p>fixture</p>' };
    expect(
      parseQzoneRecall(
        jsonp({
          code: 0,
          data: {
            data: [feed],
            main: { hasMoreFeeds: true, offset: 40, count: 10, total_number: 1 },
          },
        }),
        'related',
        40,
      ),
    ).toMatchObject({ nextCursor: 'offset=41', hasMore: true, incomplete: false });
    for (const count of [undefined, 0, -1, 101, 'bad'])
      expect(
        parseQzoneRecall(
          jsonp({
            code: 0,
            data: { data: [feed], main: { hasMoreFeeds: true, offset: 40, count } },
          }),
          'related',
          40,
        ),
      ).toMatchObject({ nextCursor: undefined, incomplete: true });
    expect(
      parseQzoneRecall(
        jsonp({ code: 0, data: { data: [], main: { hasMoreFeeds: true, offset: 40, count: 10 } } }),
        'related',
        40,
      ),
    ).toMatchObject({ nextCursor: undefined, incomplete: true });
  });
  it('preserves activity hints without deriving action kinds from post app IDs', () => {
    const result = parseQzoneRecall(
      jsonp({
        code: 0,
        data: {
          data: [
            { uin: 10002, appid: 311, feedstime: '好友赞了你的说说', html: '<div>fixture</div>' },
          ],
          main: {},
        },
      }),
      'related',
    );
    expect(result.feeds[0]).toMatchObject({ appid: 311, actionHint: '好友赞了你的说说' });
  });
  it('uses scope=7 with the original continuation protocol', async () => {
    const fetch = mockBody({ code: 0, data: { data: [], main: { hasMoreFeeds: false } } });
    await getQzoneFeeds(cred, cred.uin, 1, 10, undefined, 'basetime=123&pagenum=2', 7);
    const url = new URL(fetch.mock.calls[0]![0]);
    expect(url.searchParams.get('scope')).toBe('7');
    expect(url.searchParams.get('pagenum')).toBe('2');
    expect(url.searchParams.get('externparam')).toBe('basetime=123&pagenum=2');
  });
  it('continues a friend feed without externparam and carries QQ pagination state', async () => {
    const firstBody = {
      code: 0,
      data: {
        data: [{ uin: 10002, key: 'first' }],
        main: {
          hasMoreFeeds: true,
          begintime: 1795300000,
          pagenum: 2,
          aisortEndTime: 1795400000,
          aisortBeginTime: 1795200000,
          aisortNextTime: 1795300001,
          aisortOffset: 12,
          icServerTime: 1795400002,
          uinlist: '10002,10003',
          daylist: '20261121',
          dayspac: 1,
        },
      },
    };
    const fetch = mockBody({});
    fetch.mockResolvedValueOnce(new Response(jsonp(firstBody)));
    fetch.mockResolvedValueOnce(
      new Response(
        jsonp({
          code: 0,
          data: {
            data: [{ uin: 10003, key: 'second' }],
            main: { hasMoreFeeds: 1, pagenum: 3, externparam: 'opaque+/= state' },
          },
        }),
      ),
    );
    fetch.mockResolvedValueOnce(
      new Response(
        jsonp({ code: 0, data: { data: [], main: { hasMoreFeeds: 1, icServerTime: 1795400100 } } }),
      ),
    );

    const first = await getQzoneFeeds(cred, cred.uin);
    expect(first.nextCursor).toBeTruthy();
    const second = await getQzoneFeeds(cred, cred.uin, 1, 10, undefined, first.nextCursor);
    expect(second.feeds.map((feed) => feed.key)).toEqual(['second']);
    expect(second.nextCursor).toBeTruthy();
    const query = new URL(fetch.mock.calls[1]![0]).searchParams;
    expect(Object.fromEntries(query)).toMatchObject({
      begintime: '1795300000',
      pagenum: '2',
      aisortEndTime: '1795400000',
      aisortBeginTime: '1795200000',
      getAisort: '1795300001',
      aisortOffset: '12',
      icServerTime: '1795400002',
      uinlist: '10002,10003',
      daylist: '20261121',
      dayspac: '1',
      refresh: '0',
    });
    expect(query.has('externparam')).toBe(false);
    const stalled = await getQzoneFeeds(cred, cred.uin, 1, 10, undefined, second.nextCursor);
    expect(stalled).toEqual({ feeds: [], hasMore: true });
    const continued = new URL(fetch.mock.calls[2]![0]).searchParams;
    expect(continued.get('pagenum')).toBe('3');
    expect(continued.get('begintime')).toBe('1795300000');
    expect(continued.get('externparam')).toBe('opaque+/= state');
  });
  it('accepts only a forward bounded R17 server offset', () => {
    for (const offset of [undefined, 0, 9, 100001, 'bogus'])
      expect(
        parseQzoneRecall(
          jsonp({ code: 0, data: { data: [], main: { hasMoreFeeds: 1, offset } } }),
          'related',
          10,
        ),
      ).toMatchObject({ nextCursor: undefined, incomplete: true });
    expect(
      parseQzoneRecall(
        jsonp({ code: 0, data: { data: [], main: { hasMoreFeeds: 1, offset: '27' } } }),
        'related',
        10,
      ),
    ).toMatchObject({ nextCursor: 'offset=27', incomplete: false });
  });
  it('distinguishes failed/absent data from an accepted empty page', () => {
    for (const data of [{}, { code: -3000 }, { code: 0, data: {} }])
      expect(() => parseQzoneRecall(jsonp(data), 'related')).toThrow();
    expect(
      parseQzoneRecall(
        jsonp({ code: 0, data: { data: [], main: { hasMoreFeeds: 0 } } }),
        'related',
      ),
    ).toMatchObject({ feeds: [], hasMore: false });
  });
  it('collects R18 groups without inventing continuation', () => {
    const feed = { uin: 10002, appid: 311, key: 'synthetic', html: '<p>fixture</p>' };
    expect(
      parseQzoneRecall(
        jsonp({
          code: 0,
          data: { host_data: [feed], friend_data: [feed], main: { hasMoreFeeds_1: 1 } },
        }),
        'memories',
      ),
    ).toMatchObject({
      feeds: expect.any(Array),
      hasMore: true,
      nextCursor: undefined,
      incomplete: true,
    });
  });
  it('keeps recall year and related offset protocols separate, without clear=1', async () => {
    let fetch = mockBody({ code: 0, data: { data: [], main: {} } });
    await fetchQzoneRelated(cred, 27);
    let url = new URL(fetch.mock.calls[0]![0]);
    expect(url.searchParams.get('offset')).toBe('27');
    expect(url.searchParams.get('begin_time')).toBe('');
    expect(url.searchParams.get('end_time')).toBe('');
    expect(url.searchParams.get('has_get_key')).toBe('');
    expect(url.searchParams.getAll('g_tk')).toHaveLength(1);
    expect(url.searchParams.has('clear')).toBe(false);
    fetch = mockBody({ code: 0, data: { host_data: [], main: {} } });
    await fetchQzoneMemories(cred, 2020);
    url = new URL(fetch.mock.calls[0]![0]);
    expect(url.searchParams.get('year')).toBe('2020');
    expect(url.searchParams.get('login_uin')).toBe('10001');
    expect(url.searchParams.has('offset')).toBe(false);
  });
});

describe('album deep pages and exact detail', () => {
  it('continues short pages before the declared total, flags early emptiness', () => {
    expect(
      parseQzoneAlbumPage(
        jsonp({ code: 0, data: { albumsInUser: 5, albumList: [{ id: 'one' }] } }),
        0,
        40,
      ),
    ).toMatchObject({ total: 5, nextOffset: 1, warning: null });
    expect(
      parseQzoneAlbumPage(jsonp({ code: 0, data: { albumsInUser: 5, albumList: [] } }), 1, 40),
    ).toMatchObject({ nextOffset: null, warning: expect.stringContaining('提前结束') });
  });
  it('preserves unknown totals and stops at the observed end', () => {
    expect(
      parseQzoneAlbumPage(
        jsonp({ code: 0, data: { albumList: [{ id: 'one' }, { id: 'two' }] } }),
        0,
        2,
      ),
    ).toMatchObject({ total: null, nextOffset: 2 });
    expect(
      parseQzoneAlbumPage(jsonp({ code: 0, data: { albumList: [{ id: 'three' }] } }), 2, 2),
    ).toMatchObject({ total: null, nextOffset: null });
  });
  it('validates album identities and does not replace an explicit empty list with stale legacy data', () => {
    expect(
      parseQzoneAlbumPage(
        jsonp({
          code: 0,
          data: { albumList: [], albumListModeSort: [{ id: 'stale' }], albumsInUser: 0 },
        }),
        0,
        40,
      ).albums,
    ).toEqual([]);
    for (const data of [{}, { albumList: [{}] }, { albumList: [{ id: 'same' }, { id: 'same' }] }])
      expect(() => parseQzoneAlbumPage(jsonp({ code: 0, data }), 0, 40)).toThrow();
  });
  it('uses ordered offset-based R20 pagination and a bounded page size', async () => {
    const fetch = mockBody({ code: 0, data: { albumsInUser: 80, albumList: [{ id: 'a' }] } });
    await getQzoneAlbumPage(cred, '10002', 40, 40);
    const url = new URL(fetch.mock.calls[0]![0]);
    expect(url.searchParams.get('pageStart')).toBe('40');
    expect(url.searchParams.get('pageNum')).toBe('40');
    expect(url.searchParams.get('mode')).toBe('2');
    expect(url.searchParams.get('hostUin')).toBe('10002');
    expect(url.searchParams.get('uin')).toBe('10001');
  });
  it('does not substitute an unrelated video for the requested R22 key', async () => {
    mockBody({
      code: 0,
      data: {
        photos: [
          {
            picKey: 'wrong',
            is_video: 1,
            video_info: { download_url: 'https://a.qq.com/wrong.mp4' },
          },
          { picKey: 'wanted', raw: 'https://a.qpic.cn/original', width: 1920, height: 1080 },
        ],
      },
    });
    expect(await getQzoneAlbumDetail(cred, '10002', 'album', 'wanted')).toMatchObject({
      imageUrl: 'https://a.qpic.cn/original',
      videoUrl: '',
      width: 1920,
      height: 1080,
    });
    await expect(getQzoneAlbumDetail(cred, '10002', 'album', 'missing')).rejects.toThrow('定位键');
  });
  it('requires a success code for R22', async () => {
    mockBody({ data: { photos: [{ picKey: 'wanted' }] } });
    await expect(getQzoneAlbumDetail(cred, '10002', 'album', 'wanted')).rejects.toThrow();
  });
});
