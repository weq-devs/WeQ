import { classifyChatType } from '@weq/codec';
import type { AccountServices } from './context/app_context';

/**
 * 首页短句采样的短 TTL 缓存（按服务实例）。前端每次进首页都重新请求，而一次采样要对
 * 24 个会话各解码 120 条历史（decodeBody + 渲染 + 撤回查询），代价远高于「换一批」
 * 的收益。缓存整个候选池（截取前重洗），TTL 内重复请求依然每次给出不同的一批。
 */
const HOME_CHAT_LINES_TTL_MS = 5 * 60_000;
/** 缓存池上限：候选句是纯文本短句，几百条足够支撑 TTL 内的随机性。 */
const HOME_CHAT_LINES_POOL_CAP = 400;

export type HomeChatLine = { text: string; uin: string; name: string };

/**
 * 重采样结果按服务实例缓存；命中时重新洗牌缓存池再截取，保持「每次进首页换一批」的观感。
 * 用 WeakMap 按 AccountServices 实例隔离：同一 QQ 号切换数据源（configId）会换服务实例，
 * 旧缓存随之失效并被 GC，不会把上一数据源的私聊短句串到新源；账号会话关闭后缓存也随
 * 实例自动释放，无需容量淘汰。
 */
const homeChatLinesCache = new WeakMap<AccountServices, { at: number; pool: HomeChatLine[] }>();

/**
 * 走 codec 的严格分类而不是 `includes('C2C'/'GROUP')`：临时会话枚举名与群聊
 * 枚举名互相包含（如 KCHATTYPETEMPC2CFROMGROUP 同时含 C2C 与 GROUP），子串
 * 判会按判断顺序出错。这里只认真正落在 c2c_msg_table 的 direct 类（含 1 / 99 /
 * 100 / 101）；dataline / service / official 各有独立数据源，返回 null 排除。
 */
function chatKindOf(chatType: unknown): 'c2c' | 'group' | null {
  const kind = classifyChatType(chatType as string | number);
  if (kind === 'direct') return 'c2c';
  if (kind === 'group') return 'group';
  return null;
}

/**
 * 一条消息 → 纯文本，仅接受 text/at/face；出现任何媒体/卡片/引用等即返回 null
 * （整条丢弃）。首页「虚拟聊天流」只滚动展示轻量文字气泡，媒体一律排除。
 */
function plainTextLine(
  elements: readonly { type?: string; data?: { textContent?: unknown; faceText?: unknown } }[],
): string | null {
  const parts: string[] = [];
  for (const el of elements ?? []) {
    if (el.type === 'text' || el.type === 'at') {
      parts.push(String(el.data?.textContent ?? ''));
    } else if (el.type === 'face') {
      const t = String(el.data?.faceText ?? '').trim();
      parts.push(t ? `[${t}]` : '');
    } else {
      return null; // 图片/语音/视频/文件/卡片/引用… → 丢弃整条
    }
  }
  const text = parts.join('').replace(/\s+/g, ' ').trim();
  return text || null;
}

/** Fisher–Yates 就地洗牌（主进程内允许 Math.random）。 */
function shuffleInPlace<T>(arr: T[]): void {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j]!, arr[i]!];
  }
}

/**
 * 首页门面：从**私聊**会话里抽一批「别人发来的」纯文本短句，带对方昵称/QQ 号
 * （前端据 QQ 号取头像），去重后洗牌返回。刻意加随机：
 *   - 会话先洗牌再取子集（不局限于最近几个）；
 *   - 每个会话多读一些历史再随机挑（不总是最新那几条）；
 * 配合前端「每次进首页都重新请求」，做到每次打开都换一批。
 * 只留 text/face、按可读长度筛选、剔除链接、剔除自己发的。
 * 账号无法确认（无 uin）时不缓存，避免异常状态串号。
 */
export async function sampleHomeChatLines(
  svc: AccountServices,
  limit: number,
): Promise<HomeChatLine[]> {
  const selfUin = (await svc.profile.getSelfProfile())?.uin ?? -1n;
  const cached = homeChatLinesCache.get(svc);
  if (cached && Date.now() - cached.at < HOME_CHAT_LINES_TTL_MS) {
    shuffleInPlace(cached.pool);
    return cached.pool.slice(0, limit);
  }

  const contacts = await svc.recentContacts.getRecentContact(200);
  const c2c = contacts.filter((c) => chatKindOf(c.chatType) === 'c2c');
  shuffleInPlace(c2c);
  const picked = c2c.slice(0, 24);

  const perConv = await Promise.all(
    picked.map(async (c) => {
      try {
        // 多读一点历史，给随机挑选更大的样本空间（一次查询开销不大）。
        const rows = await svc.msgs.getC2cLatest(c.targetUid, 120);
        return { c, rows };
      } catch {
        return { c, rows: [] as Awaited<ReturnType<typeof svc.msgs.getC2cLatest>> };
      }
    }),
  );

  const seen = new Set<string>();
  const pool: HomeChatLine[] = [];
  for (const { c, rows } of perConv) {
    const name = c.targetRemark || c.targetDisplayName || c.senderNick || String(c.targetUin);
    const uin = c.targetUin ? String(c.targetUin) : '';
    for (const r of rows) {
      if (r.senderUin === selfUin) continue; // 只保留别人发的
      const text = plainTextLine(r.elements as never);
      if (!text) continue;
      const len = [...text].length;
      if (len < 3 || len > 28) continue;
      if (/https?:\/\//i.test(text)) continue;
      if (seen.has(text)) continue;
      seen.add(text);
      pool.push({ text, uin, name });
    }
  }

  if (selfUin >= 0n) {
    homeChatLinesCache.set(svc, {
      at: Date.now(),
      pool: pool.slice(0, HOME_CHAT_LINES_POOL_CAP),
    });
  }

  shuffleInPlace(pool);
  return pool.slice(0, limit);
}
