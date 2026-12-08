/**
 * 「Unicode 字符表情」face_id → emoji 字形 的硬编码映射。
 *
 * 这类表情在 emoji.db 的 `base_sys_emoji_table` 中 81214 列非 0，其 faceId 就是
 * emoji 的 Unicode code point（如 😊 = 128522）。它们会被当成 faceElement /
 * 贴表情发送，但没有对应的本地图片资源（`<id>/apng/<id>.png` 不存在），必须直接
 * 按字符渲染，否则只能回退成 `[表情128522]` 文字。
 *
 * 表数据由 `packages/db/test/emoji.ts` 从 emoji.db 导出（当前 68 个）。faceId 与
 * 字形的关系就是 `String.fromCodePoint(faceId)`；如需更新（QQ 新增此类表情），
 * 重新跑该测试并替换下表即可。
 */

export const UNICODE_FACE_MAP: Record<number, string> = {
  9728: '☀',
  9749: '☕',
  9786: '☺',
  10024: '✨',
  10068: '❔',
  127801: '🌹',
  127817: '🍉',
  127822: '🍎',
  127827: '🍓',
  127836: '🍜',
  127838: '🍞',
  127847: '🍧',
  127866: '🍺',
  127867: '🍻',
  127881: '🎉',
  127978: '🏪',
  128014: '🐎',
  128020: '🐔',
  128027: '🐛',
  128046: '🐮',
  128051: '🐳',
  128053: '🐵',
  128054: '🐶',
  128055: '🐷',
  128056: '🐸',
  128064: '👀',
  128070: '👆',
  128074: '👊',
  128076: '👌',
  128077: '👍',
  128078: '👎',
  128079: '👏',
  128098: '👢',
  128102: '👦',
  128103: '👧',
  128123: '👻',
  128137: '💉',
  128147: '💓',
  128157: '💝',
  128163: '💣',
  128164: '💤',
  128166: '💦',
  128168: '💨',
  128169: '💩',
  128170: '💪',
  128235: '📫',
  128293: '🔥',
  128299: '🔫',
  128513: '😁',
  128514: '😂',
  128516: '😄',
  128522: '😊',
  128524: '😌',
  128525: '😍',
  128527: '😏',
  128530: '😒',
  128531: '😓',
  128532: '😔',
  128536: '😘',
  128538: '😚',
  128540: '😜',
  128541: '😝',
  128557: '😭',
  128560: '😰',
  128561: '😱',
  128563: '😳',
  128591: '🙏',
  128684: '🚬',
};

const UNICODE_EMOJI_RE = /\p{Extended_Pictographic}/u;

/**
 * 把 QQ 的 `faceId` / 贴表情 `emojiId` 解析为 Unicode 字符字形。
 *
 * 1. 先查 68 项硬编码表（覆盖 `☀`/`☺` 等非 Extended_Pictographic 变体）；
 * 2. 当 `emojiType === 2`（来自消息 `40062` 列 tag `48302`）时，说明 QQ 已明确声明
 *    该 id 为 Unicode 码点（如 `12951` = `㊗`、`9889` = `⚡`、`127868` = `🍼`），
 *    校验为合法非控制码点后直接 `String.fromCodePoint(faceId)`；
 * 3. `emojiType` 未提供时（旧缓存或消息体 `FaceElement`），仅对 `>= 0x2000` 且满足
 *    Unicode `Extended_Pictographic` 的码点按字符渲染；`emojiType === 1` 明确为
 *    QQ 系统表情，不做 Unicode 猜测。
 */
export function resolveUnicodeFaceGlyph(faceId: number, emojiType?: number): string | undefined {
  if (!Number.isInteger(faceId) || faceId < 0 || faceId > 0x10ffff) return undefined;
  if (emojiType === 1) return undefined;
  const mapped = UNICODE_FACE_MAP[faceId];
  if (mapped) return mapped;
  if (
    (faceId >= 0xd800 && faceId <= 0xdfff) ||
    faceId < 0x20 ||
    (faceId >= 0x7f && faceId <= 0x9f)
  ) {
    return undefined;
  }
  if (emojiType === 2) {
    return String.fromCodePoint(faceId);
  }
  if (faceId >= 0x2000) {
    const glyph = String.fromCodePoint(faceId);
    if (UNICODE_EMOJI_RE.test(glyph)) return glyph;
  }
  return undefined;
}
