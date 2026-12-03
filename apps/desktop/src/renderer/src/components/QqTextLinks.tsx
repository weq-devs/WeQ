import { openLink, splitLinks } from '../lib/linkify';

/** 普通正文与 QQ 文本元素共用链接识别，保留原始文字和换行。 */
export function QqTextLinks({ text }: { text: string }) {
  // QQ 部分客户端发出的文本使用裸 \r 换行；DOM 文本节点下 CSS pre-wrap 只认 \n。
  const normalized = text.replace(/\r\n?/g, '\n');
  let offset = 0;
  return (
    <>
      {splitLinks(normalized).map((part) => {
        const start = offset;
        offset += part.text.length;
        return part.kind === 'link' ? (
          <button
            key={start}
            type="button"
            className="qq-link"
            title={part.href}
            onClick={(event) => {
              event.stopPropagation();
              void openLink(part.href, event.currentTarget.ownerDocument);
            }}
          >
            {part.text}
          </button>
        ) : (
          <span key={start}>{part.text}</span>
        );
      })}
    </>
  );
}
