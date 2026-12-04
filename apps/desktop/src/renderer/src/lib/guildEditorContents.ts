export type GuildContent =
  | { type: 'text'; text: string }
  | { type: 'mention'; tinyId: string; nickname: string }
  | { type: 'face'; id: string };

/** 把编辑器 DOM 还原成协议片段；块级换行压成 `\n`，首尾空白去掉。 */
export function readGuildEditorContents(root: HTMLElement): {
  contents: GuildContent[];
  text: string;
} {
  const contents: GuildContent[] = [];
  let text = '';

  const flush = () => {
    if (!text) return;
    contents.push({ type: 'text', text });
    text = '';
  };

  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      text += (node.textContent ?? '').replace(/\u00a0/g, ' ');
      return;
    }
    if (!(node instanceof HTMLElement)) return;
    if (node.dataset.weqMention) {
      flush();
      contents.push({
        type: 'mention',
        tinyId: node.dataset.weqMention,
        nickname: node.dataset.weqName || '',
      });
      return;
    }
    if (node.dataset.weqFace) {
      flush();
      contents.push({ type: 'face', id: node.dataset.weqFace });
      return;
    }
    if (node.tagName === 'BR') {
      text += '\n';
      return;
    }
    const block = node.tagName === 'DIV' || node.tagName === 'P';
    if (block && text && !text.endsWith('\n')) text += '\n';
    for (const child of node.childNodes) walk(child);
    if (block && text && !text.endsWith('\n')) text += '\n';
  };

  for (const child of root.childNodes) walk(child);
  flush();

  // 首尾只有空白 / 换行的文本片段没有意义，顺手把连续换行收紧。
  const trimmed = contents.flatMap((part, index): GuildContent[] => {
    if (part.type !== 'text') return [part];
    let value = part.text.replace(/\n{3,}/g, '\n\n');
    if (index === 0) value = value.replace(/^\s+/, '');
    if (index === contents.length - 1) value = value.replace(/\s+$/, '');
    return value ? [{ type: 'text', text: value }] : [];
  });

  const plain = trimmed
    .map((part) =>
      part.type === 'text'
        ? part.text
        : part.type === 'mention'
          ? `@${part.nickname || part.tinyId}`
          : '[表情]',
    )
    .join('');
  return { contents: trimmed, text: plain };
}
