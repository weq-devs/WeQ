import { bundledSystemFaceCatalog } from '@weq/service/system-face-text';
import {
  type EmojiItem,
  systemFaceItem,
  unicodeFaceItem,
} from '../im-template/template/emojiPacks';

export type ReactionItem = { code: string; title: string; item: EmojiItem };
export type FaceGroup = {
  unicode?: boolean;
  items: { id: string | number; desc: string; glyph?: string }[];
};

// Android QQ 9.3.85 旧回应面板的系统排除项，按 AQLid 映射成服务端 QSid。
const excludedSystemCodes = new Set(
  `0 1 2 3 6 7 11 13 15 18 19 20 22 31 35 36 37 46 56 59 64 67 77 86
105 107 108 110 112 114 119 121 137 146 169 172 177 178 185 187 193 194 198 200 202 204 206 210
211 215 216 217 218 221 223 224 225 226 229 230 231 233 235 237 238 239 241 244 263 283 286 288
292 300 301 311 312 317 323 325 392 393 394`.split(/\s+/),
);

// 这些表情在常规目录隐藏，macOS QQ 7.0.4 仍为它们提供回应图标。
const hiddenWithReactionIcon = new Set(
  '122 180 203 214 219 222 227 232 240 243 278 290 322'.split(' '),
);

// 同版本 Android 随包 face_config.json 的字符目录，按 AQLid 排除 19 项后取 QCid。
const unicodeReactionGlyphs = new Set(
  `😊 😌 😚 😓 😰 😝 😁 😜 ☺ 😉 😔 😄 😏 😒 😳 😘 😭 😂 💪 👊 👍 ☝ 👏 ✌
👌 👈 👉 👇 👃 👄 👂 🍚 🍝 🍜 🍙 🍧 🍣 🎂 🍞 🍔 🍳 🍟 🍺 🍻 🍸 ☕ 🍎 🍊
🍓 🍉 💊 🎄 🌹 🎉 🌴 💝 🎀 🎈 🐚 💍 👑 🔔 ⭐ ✨ 💨 💦 🔥 🏆 💰 💤 ⚡ 👣
♨ 📫 🔑 🔒 ✈ 🚄 🚗 🚤 🚲 🚀 🚌 ⛵ 👩 👨 👧 👦 🐵 🐙 💀 🐤 🐨 🐮 🐛 🐠
🐯 👼 🐧 🐳 🐭 👒 👗 💄 👠 🌂 👜 👙 👕 👟 ☁ ☀ ☔ 🌙 ⛄ ⭕ ❌ ❔ ❕ ☎
📷 📱 📠 💻 🎥 🎤 💿 💓 ♣ 🀄 〽 🎰 🚥 🚧 🎸 💈 🛀 🚽 🏠 ⛪ 🏦 🏥 🏨 🏧
🚹 🚺`.split(/\s+/),
);

export const REACTION_BUTTON_MIN_WIDTH = 44;

/** 使用实际内容宽度，始终为更多表情预留一格。 */
export function quickReactionCapacity(width: number): number {
  return Number.isFinite(width)
    ? Math.max(0, Math.floor(width / REACTION_BUTTON_MIN_WIDTH) - 1)
    : 0;
}

export function reactionItems(groups: readonly FaceGroup[]): ReactionItem[] {
  const items = new Map<string, ReactionItem>();
  const bundled = bundledSystemFaceCatalog();
  const hidden = new Set(
    bundled
      .filter((face) => face.hidden && !hiddenWithReactionIcon.has(face.id))
      .map((face) => face.id),
  );
  const unicodeItems = new Map<string, ReactionItem>();
  function addSystemFace(id: string, desc: string) {
    if (!/^\d{1,3}$/.test(id) || excludedSystemCodes.has(id) || hidden.has(id) || items.has(id))
      return;
    items.set(id, { code: id, title: desc, item: systemFaceItem(id, desc) });
  }

  for (const group of groups) {
    for (const face of group.items) {
      const id = String(face.id);
      if (group.unicode) {
        const glyph = (face.glyph || id).replace(/[\uFE0E\uFE0F]$/u, '');
        if (!unicodeReactionGlyphs.has(glyph)) continue;
        const code = String(glyph.codePointAt(0));
        if (!unicodeItems.has(code))
          unicodeItems.set(code, {
            code,
            title: face.desc,
            item: unicodeFaceItem(glyph, face.desc),
          });
      } else {
        addSystemFace(id, face.desc);
      }
    }
  }
  for (const face of bundled) addSystemFace(face.id, face.desc);
  for (const glyph of unicodeReactionGlyphs) {
    const code = String(glyph.codePointAt(0));
    if (!unicodeItems.has(code))
      unicodeItems.set(code, { code, title: glyph, item: unicodeFaceItem(glyph, glyph) });
  }
  return [...items.values(), ...unicodeItems.values()];
}

// 使用现有系统表情资源；目录尚未返回时也能立即绘制默认回应。
const defaultReactions: ReactionItem[] = [
  ['76', '赞'],
  ['66', '爱心'],
  ['14', '微笑'],
  ['9', '大哭'],
  ['182', '笑哭'],
  ['49', '抱抱'],
].map(([code, title]) => ({ code: code!, title: title!, item: systemFaceItem(code!, title!) }));

export function quickReactions(
  recent: readonly string[],
  catalog: readonly ReactionItem[],
): ReactionItem[] {
  const items = new Map([...defaultReactions, ...catalog].map((item) => [item.code, item]));
  return [...new Set([...recent, ...defaultReactions.map((item) => item.code)])]
    .flatMap((code) => (items.has(code) ? [items.get(code)!] : []))
    .slice(0, 6);
}

export { defaultReactions as DEFAULT_REACTIONS };
