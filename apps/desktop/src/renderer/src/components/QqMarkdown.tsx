import { lazy, memo, type ReactNode, Suspense } from 'react';
import { ContentErrorBoundary } from './ContentErrorBoundary';
import type { MessageFontSizing } from '../lib/messageFontSize';
import { mixedFontSizeApplies } from '../lib/messageFontSize';
import { MessageFontText } from './MessageFontText';

const Content = lazy(() =>
  import('./QqMarkdownContent').then((module) => ({ default: module.QqMarkdown })),
);

/** 普通聊天启动不下载 Markdown 与高亮引擎；首次遇到对应内容时再加载。 */
export interface QqMarkdownProps {
  text: string;
  bot?: boolean;
  plainText?: string;
  renderLink?: (href: string, children: ReactNode) => ReactNode;
  fontSizing?: MessageFontSizing;
}

export const QqMarkdown = memo(function QqMarkdown(props: QqMarkdownProps) {
  const text = props.plainText ?? props.text;
  const sizing = props.fontSizing;
  const plain = (
    <div className="qq-md weq-asst-md whitespace-pre-wrap">
      {sizing && (sizing.effect === 'huge' || mixedFontSizeApplies(text)) ? (
        <MessageFontText text={text} {...sizing} />
      ) : (
        text
      )}
    </div>
  );
  return (
    <ContentErrorBoundary fallback={plain} resetKey={props.text}>
      <Suspense fallback={plain}>
        <Content {...props} />
      </Suspense>
    </ContentErrorBoundary>
  );
});
