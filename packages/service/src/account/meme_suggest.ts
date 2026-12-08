/**
 * MemeSuggestService —— 输入框关键词联想梗图（`PicSearchSvr.PullPics`）。
 *
 * 前端拿输入框纯文本对照官方关联词库（`resources/meme-suggest/words.json`）做
 * 精确命中判断，只有命中才调到这里。所以本服务**不读词库**（避免主进程与渲染层
 * 各存一份 17k 词），只负责两件事：
 *
 *   1. 借在线 QQ 的 SSO 发一包 `PullPics` 搜索，把结果规整成界面可直接用的形状；
 *   2. `keyword` 级缓存 + 在途合并 —— 输入框删一个字又打回来、快速重试都不会重复发包。
 *
 * 离线（`resolvePid()` 抛错或静态账号没有在线 pid）时**不报错退出**，返回
 * `unavailable: true`，前端静默不展示 —— 输入联想失败不该打断打字。
 *
 * 图片本身不在这里下载：发送走 `messageSend.sendMedia`，协议层 `readMediaSource`
 * 对 http(s) URL 已经有界下载（见 `@weqbot/protocol` 的 `media-source.ts`）。
 */

import type { NtHelperBinding } from '@weq/native';
import { searchMeme, type MemeSticker } from '@weqbot/protocol';

/** 一次联想查询的返回。 */
export interface MemeSuggestResult {
  /** 在线 QQ 不可用（未登录 / 完全离线 / 静态账号未挂 QQ）—— 不是错误。 */
  unavailable: boolean;
  /** 服务端回包里的结果集 id（顶层字段 6）。 */
  requestId: string;
  items: MemeSticker[];
}

/** 结果缓存时长：签名的 `t` 有效期是小时级，5 分钟足够避开连打。 */
const CACHE_TTL_MS = 5 * 60 * 1000;
/** 缓存的关键词上限（每个 50 条结果，撑不到几 MB）。 */
const CACHE_LIMIT = 32;

interface CacheEntry {
  at: number;
  result: MemeSuggestResult;
}

/** `keyword` 的防御性上限（词表实测最长 24 字符；前端已按词表长度短路）。 */
const MAX_KEYWORD_LENGTH = 64;

/** 含换行 / 制表 / C0 控制符的输入不是正常关键词（多行应走正文发送）。 */
function hasControlCharacter(text: string): boolean {
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export class MemeSuggestService {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<MemeSuggestResult>>();

  constructor(
    private readonly nt: Pick<NtHelperBinding, 'sendPacket'>,
    private readonly resolvePid: () => number,
  ) {}

  /**
   * 按关键词搜索梗图。
   *
   * 同一关键词并发调用共用一次发包；5 分钟内的重复调用直接回缓存。
   * 离线 / 未登录返回 `unavailable`，不抛错 —— 调用方（tRPC）据此让前端静默隐藏。
   */
  async search(keyword: string): Promise<MemeSuggestResult> {
    const text = keyword.trim();
    if (!text || text.length > MAX_KEYWORD_LENGTH || hasControlCharacter(text)) {
      return { unavailable: false, requestId: '', items: [] };
    }
    const cached = this.cache.get(text);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      // 命中缓存时刷新位置（Map 保持插入序，最旧的在最前）。
      this.cache.delete(text);
      this.cache.set(text, cached);
      return cached.result;
    }
    const pending = this.inflight.get(text);
    if (pending) return pending;

    const run = this.fetch(text)
      .then((result) => {
        // 离线结果不缓存：QQ 上线后应当立刻能查到。
        if (!result.unavailable) this.remember(text, result);
        return result;
      })
      .finally(() => {
        this.inflight.delete(text);
      });
    this.inflight.set(text, run);
    return run;
  }

  private async fetch(keyword: string): Promise<MemeSuggestResult> {
    let pid: number;
    try {
      pid = this.resolvePid();
    } catch {
      return { unavailable: true, requestId: '', items: [] };
    }
    if (!Number.isInteger(pid) || pid <= 0) {
      return { unavailable: true, requestId: '', items: [] };
    }
    const result = await searchMeme(this.nt, pid, keyword);
    return { unavailable: false, ...result };
  }

  private remember(keyword: string, result: MemeSuggestResult): void {
    this.cache.set(keyword, { at: Date.now(), result });
    while (this.cache.size > CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }
}
