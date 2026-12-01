import { createContext } from 'react';

export type GroupNoticeCardTarget = { groupCode: string; noticeId: string };

export const GroupNoticeCardNavigationContext = createContext<
  ((target: GroupNoticeCardTarget, anchor: HTMLElement) => void) | null
>(null);
