import { useEffect, useMemo, type RefObject } from 'react';
import {
  backgroundArchivePolicy,
  backgroundResult,
  type TaskArchive,
} from '../../../shared/task_archive';
import type { Conversation, Message } from '../im-template/template/types';
import { backgroundTaskId, type BackgroundTaskEntry } from './useBackgroundTasks';
import type { TaskArchiveBinding } from './useTaskArchive';
import { acknowledgeVisibleTaskResult } from './useObservedTaskResult';
import { acknowledgeForwardTask } from '../state/backgroundTasks';
import { taskNotificationForeground } from '../lib/taskNotificationPresentation';

export function useObservedForwardResults(
  binding: TaskArchiveBinding | null,
  conversation: Conversation | null | undefined,
  messages: readonly Message[] | undefined,
  messageScroll: RefObject<HTMLDivElement | null> | undefined,
  tasks: readonly BackgroundTaskEntry[],
  archive: TaskArchive,
) {
  const anchors = useMemo(() => {
    if (!binding || !conversation || !messages?.length) return [];
    return tasks.flatMap((entry) => {
      const { task } = entry;
      const targets = task.forwardTargets;
      if (task.kind !== 'forward' || targets?.length !== 1 || !backgroundArchivePolicy(task).auto)
        return [];
      const target = targets[0]!;
      if (
        target.id !== conversation.id ||
        target.kind !== (conversation.type === 'group' ? 'group' : 'c2c')
      )
        return [];
      const id = backgroundTaskId(entry);
      const result = backgroundResult(task);
      if (archive[id]?.result === result) {
        const { archivedAt, restored, deleted } = archive[id]!;
        if (archivedAt !== undefined || restored || deleted) return [];
      }
      const message = messages.find(
        (row) =>
          !row.optimistic &&
          ((target.seq && row.msgSeq === target.seq) ||
            (target.messageId && (row.msgId === target.messageId || row.id === target.messageId))),
      );
      return message
        ? [
            {
              id,
              result,
              row: message.id,
              windowId: entry.source === 'window' ? task.id : undefined,
            },
          ]
        : [];
    });
  }, [archive, binding, conversation, messages, tasks]);
  useEffect(() => {
    const scroll = messageScroll?.current;
    if (!binding || !scroll || !anchors.length) return;
    const pending = new Set(anchors);
    const mounted = new Map<Element, typeof anchors>();
    const visible = new Set<Element>();
    const see = () => {
      if (!taskNotificationForeground()) return;
      for (const element of visible) {
        if (!scroll.contains(element)) continue;
        for (const anchor of mounted.get(element) ?? []) {
          if (!pending.delete(anchor)) continue;
          const acknowledge = anchor.windowId
            ? acknowledgeForwardTask(anchor.windowId)
            : acknowledgeVisibleTaskResult(binding, { id: anchor.id, result: anchor.result });
          void acknowledge.catch(() => pending.add(anchor));
        }
      }
    };
    const intersection = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) visible.add(entry.target);
          else visible.delete(entry.target);
        }
        see();
      },
      { root: scroll },
    );
    const mountRows = () => {
      for (const row of mounted.keys()) {
        if (scroll.contains(row)) continue;
        intersection.unobserve(row);
        mounted.delete(row);
        visible.delete(row);
      }
      for (const anchor of pending) {
        const element = scroll.querySelector<HTMLElement>(
          `[data-message-id="${CSS.escape(anchor.row)}"]`,
        );
        if (!element) continue;
        const known = mounted.get(element);
        if (!known) {
          intersection.observe(element);
          mounted.set(element, [anchor]);
        } else if (!known.includes(anchor)) known.push(anchor);
      }
    };
    const observer = new MutationObserver(mountRows);
    observer.observe(scroll, { childList: true, subtree: true });
    window.addEventListener('focus', see);
    document.addEventListener('visibilitychange', see);
    mountRows();
    return () => {
      observer.disconnect();
      intersection.disconnect();
      window.removeEventListener('focus', see);
      document.removeEventListener('visibilitychange', see);
    };
  }, [anchors, binding, messageScroll]);
}
