/**
 * `account.memeSuggest.*` — 输入框关键词联想梗图（`PicSearchSvr.PullPics`）。
 *
 * 词库命中判断放在渲染层：它按 `resources/meme-suggest/words.json` 建一次
 * `Set<string>`，只有整段输入精确命中才调用 {@link MemeSuggestRouter.search}，
 * 所以「不在词库里不查询」不需要主进程再读一遍 17k 词。
 *
 * 图片字节不经过 tRPC：查询回包里的 `thumbUrl` / `url` 是带签名的 CDN 直链，
 * 前端 `img-src` 已放行 `https://wa.qq.com`；发送时把 URL 交给
 * `messageSend.sendMedia`，协议层自己完成有界下载。
 */
import { OperationError } from '@weq/service';

import { z } from 'zod/v3';
import { getAppContext, type AccountServices } from '../../context/app_context';
import { procedure, router } from '../trpc';
import { requireQqOnlineForAlbum } from '../../account_resource_exports';

/** 梗图 CDN 白名单：只认这个前缀，杜绝把任意 URL 交给发送链路。 */
const MEME_URL_PREFIX = 'https://wa.qq.com/qgif-web/';

function requireServices(): AccountServices {
  const ctx = getAppContext();
  if (!ctx.services) {
    throw new OperationError(
      'No account session open — call bootstrap.openAccount first.',
      'expected',
    );
  }
  return ctx.services;
}

function assertMemeUrl(url: string): string {
  const text = url.trim();
  if (!text.startsWith(MEME_URL_PREFIX)) {
    throw new OperationError('梗图地址不是受信任的 CDN 资源。', 'expected');
  }
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new OperationError('梗图地址格式不合法。', 'expected');
  }
  if (parsed.protocol !== 'https:' || parsed.host !== 'wa.qq.com') {
    throw new OperationError('梗图地址不是受信任的 CDN 资源。', 'expected');
  }
  if (!parsed.pathname.startsWith('/qgif-web/')) {
    throw new OperationError('梗图地址不是受信任的 CDN 资源。', 'expected');
  }
  return parsed.href;
}

export const memeSuggestRouter = router({
  /** 按关键词查一批梗图（在线 QQ 不可用时 `unavailable: true`，不报错）。 */
  search: procedure
    .input(z.object({ keyword: z.string().min(1).max(64) }))
    .query(({ input }) => requireServices().memeSuggest.search(input.keyword)),

  /**
   * 把一条梗图当表情发出去（`subType: 1` 动画表情）。
   *
   * `source` 直接给 CDN URL：协议层 `readMediaSource` 对 http(s) URL 有界下载，
   * 主进程不必把图片读进内存，也不需要在本地落盘。
   */
  send: procedure
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        tempGroupCode: z.union([z.string().min(1), z.number()]).optional(),
        url: z.string().min(1),
        width: z.number().int().positive().max(4096),
        height: z.number().int().positive().max(4096),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireServices();
      requireQqOnlineForAlbum(services);
      const url = assertMemeUrl(input.url);
      return services.messageSend.sendMedia({
        peerType: input.peerType,
        targetId: input.targetId,
        ...(input.tempGroupCode !== undefined ? { tempGroupCode: input.tempGroupCode } : {}),
        kind: 'image',
        source: url,
        subType: 1,
        summary: '[动画表情]',
        width: input.width,
        height: input.height,
      });
    }),
});
