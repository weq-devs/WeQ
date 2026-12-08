/**
 * 「Unicode 字符表情」face_id → emoji 字形解析（复用 common 同源实现）。
 *
 * 这类表情在 emoji.db 的 `base_sys_emoji_table` 中 81214 列非 0，其 faceId 就是
 * emoji 的 Unicode code point（如 😊 = 128522）。它们被当成 faceElement 发送，但
 * 没有本地图片资源（`<id>/apng/<id>.png` 不存在），必须直接按字符渲染。
 */

export { UNICODE_FACE_MAP, resolveUnicodeFaceGlyph } from '../../common/unicodeFaceMap';
