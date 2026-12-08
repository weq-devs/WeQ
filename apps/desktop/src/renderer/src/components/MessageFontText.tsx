import { Fragment } from 'react';
import type { MessageFontSizeEffect } from '@weq/codec';
import { messageFontSizeRuns } from '../lib/messageFontSize';

export function MessageFontText({
  text,
  effect,
  seed,
}: {
  text: string;
  effect?: MessageFontSizeEffect;
  seed: number;
}) {
  return (
    messageFontSizeRuns(text, effect, seed)?.map(({ index, text, size }) =>
      size ? (
        <span key={index} className={`weq-message-font-${size}`}>
          {text}
        </span>
      ) : (
        <Fragment key={index}>{text}</Fragment>
      ),
    ) ?? text
  );
}
