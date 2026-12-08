import { openLink, splitLinks } from '../lib/linkify';
import type { MessageFontSizeEffect } from '@weq/codec';
import { fontSeedAt } from '../lib/messageFontSize';
import { MessageFontText } from './MessageFontText';

/** 普通正文与 QQ 文本元素共用链接识别，保留原始文字和换行。 */
export function QqTextLinks({
  text,
  fontSize,
  fontSeed = 0,
}: {
  text: string;
  fontSize?: MessageFontSizeEffect;
  fontSeed?: number;
}) {
  // QQ 部分客户端发出的文本使用裸 \r 换行；DOM 文本节点下 CSS pre-wrap 只认 \n。
  const normalized = text.replace(/\r\n?/g, '\n');
  let offset = 0;
  return (
    <>
      {splitLinks(normalized).map((part) => {
        const start = offset;
        offset += part.text.length;
        const content = fontSize ? (
          <MessageFontText
            key={start}
            text={part.text}
            effect={fontSize}
            seed={fontSeedAt(fontSeed, start)}
          />
        ) : (
          part.text
        );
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
            {content}
          </button>
        ) : (
          <span key={start}>{content}</span>
        );
      })}
    </>
  );
}
