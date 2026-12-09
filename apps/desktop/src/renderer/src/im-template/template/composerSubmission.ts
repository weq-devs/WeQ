import { tokenToElement } from './draftElements';
import { parseMessageParts } from './emojiPacks';

export type ComposerSubmitOptions = {
  extraTokens?: string[];
  text?: string;
  keepBody?: boolean;
  omitQuote?: boolean;
  /** 单张图片或收藏表情以图文混排形态发出，套上一层消息气泡。 */
  wrapInBubble?: boolean;
};

/** 仅含单张图片或收藏表情且无引用、文本与其他附件时，支持套气泡发送。 */
export function canSendSingleMediaInBubble(input: {
  body: string;
  hasQuote?: boolean;
  hasSingleSend?: boolean;
  hasMediaAttachments?: boolean;
}): boolean {
  if (input.hasQuote || input.hasSingleSend || input.hasMediaAttachments || !input.body)
    return false;
  const parts = parseMessageParts(input.body);
  if (parts.length !== 1) return false;
  const part = parts[0]!;
  if (part.type === 'emoji') return part.item.kind === 'fav';
  if (part.type !== 'element') return false;
  const element = tokenToElement(part.raw) as { kind?: unknown } | null;
  return element?.kind === 'pic';
}

/** 提交时捕获正文与槽位；独立附件不带走正文，也不改变现有 token 顺序。 */
export function composerSubmission(input: {
  body: string;
  singleToken: string | null;
  quoteToken: string | null;
  options?: ComposerSubmitOptions;
}) {
  const options = input.options ?? {};
  const tokens = [
    ...(!options.omitQuote && input.quoteToken ? [input.quoteToken] : []),
    ...(input.singleToken ? [input.singleToken] : []),
    ...(options.extraTokens ?? []),
  ];
  const text = input.singleToken ? '' : (options.text ?? input.body);
  // QQ 接受空白正文，但只有引用时仍需一段非空文本；不回写输入框或草稿。
  const quoteOnly = !text && !options.omitQuote && input.quoteToken && tokens.length === 1;
  const hasQuote = Boolean(!options.omitQuote && input.quoteToken);
  const basePayload = `${quoteOnly ? ' ' : text}${tokens.join('')}`;
  const payloadBody =
    options.wrapInBubble &&
    canSendSingleMediaInBubble({
      body: basePayload,
      hasQuote,
      hasSingleSend: Boolean(input.singleToken),
    })
      ? `${basePayload}\n`
      : basePayload;
  return {
    payloadBody,
    empty: !text && tokens.length === 0,
    clearsBody: !input.singleToken && !options.keepBody,
  };
}
