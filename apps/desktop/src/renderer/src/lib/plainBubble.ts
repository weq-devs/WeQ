/**
 * 哪些消息不套个性气泡（但仍保留普通气泡）。
 *
 * 文件卡有自己的版式（图标 + 文件名 + 大小，外加下载按钮），装扮的九宫格底图会
 * 压在卡片上，还带来自定义留白和文字色。所以：
 *   - 渲染侧给正文盒加 `qq-plain-bubble`，把它排除出装扮的绘制选择器（dressSkin）。
 *   - 消息行侧不挂 `data-bubble`，否则分组圆角和 retro 方框会跳过这条消息，
 *     和其他消息不一致。
 *
 * 只认「整条消息就是一个文件卡」；文件混在正文里时仍是普通气泡，照常接受装扮。
 */

const FILE_CARD_KINDS = new Set(['file', 'onlineFile', 'onlineFolder']);

type MaybeElement = { type?: string; data?: Record<string, unknown> };

/** 与 QqMessageContent 的 isMeaningful 一致：空文本占位不算正文。 */
function isMeaningful(element: MaybeElement): boolean {
  if (element.type === 'text') {
    return String(element.data?.textContent ?? '').length > 0;
  }
  return true;
}

/**
 * 整条消息是否只有一个文件卡元素。
 *
 * `.mov` 附件在渲染时走视频分支（borderless），这里仍按 file 处理——它同样不该
 * 套个性气泡。
 */
export function isFileCardMessage(elements?: readonly MaybeElement[]): boolean {
  if (!Array.isArray(elements)) return false;
  const meaningful = elements.filter((element) => element && isMeaningful(element));
  if (meaningful.length !== 1) return false;
  const type = meaningful[0]?.type;
  return typeof type === 'string' && FILE_CARD_KINDS.has(type);
}
