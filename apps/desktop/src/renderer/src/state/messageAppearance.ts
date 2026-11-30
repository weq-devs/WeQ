import { createContext } from 'react';
import { preferenceDefaults } from '@weq/service/client-preferences';

export { TextMarkdownContext } from './textMarkdown';
export const DEFAULT_LINK_PREVIEW_DISPLAY = { enabled: true, autoFetch: false };
const linkPreviewContext = createContext(DEFAULT_LINK_PREVIEW_DISPLAY);
export { linkPreviewContext as LinkPreviewContext };
export const MsgDecorationEnabledContext = createContext({
  bubble: preferenceDefaults.showMessageBubble,
  font: preferenceDefaults.showMessageFont,
  widget: preferenceDefaults.showAvatarPendant,
});
