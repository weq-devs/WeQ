import type { Conversation, Message, User } from '../im-template/template/types';
import { resolveMessageSender } from '../im-template/template/conversationDisplay';
import { displayUserName } from '../im-template/template/user';
import { previewNodes, previewNodesToText } from './conversationPreview';
import { selfIdentityValues } from './selfIdentity';
import { plainMessageText } from '@weq/service/message-plain-text';
import { messageGapCount, isSeqBetween } from '../im-template/template/messageGap.shared';
import { isUnpositionedFailure } from './localOutgoing';
import { grayTipOf } from '../im-template/template/messageRow.shared';

export interface SelectionMessageLoad {
  mode: 'local' | 'roaming';
  conversation: Conversation;
  startSeq: string;
  endSeq: string;
}
export type LoadSelectionMessages = (
  request: SelectionMessageLoad,
  onPage: (messages: Message[]) => void,
  signal: AbortSignal,
) => Promise<void>;
export interface SelectionGap {
  previousSeq: string;
  currentSeq: string;
  count: number;
}
export const selectionGapId = (gap: Pick<SelectionGap, 'previousSeq' | 'currentSeq'>) =>
  `gap:${gap.previousSeq}:${gap.currentSeq}`;
export function parseSelectionGap(id: string): SelectionGap | null {
  const match = /^gap:(\d{1,20}):(\d{1,20})$/.exec(id);
  if (!match || BigInt(match[2]!) <= BigInt(match[1]!) + 1n) return null;
  return {
    previousSeq: match[1]!,
    currentSeq: match[2]!,
    count: Number(BigInt(match[2]!) - BigInt(match[1]!) - 1n),
  };
}

/** 合并重叠或相接的缺口，计数与操作前拉取共用同一组区间。 */
export function mergeSelectionGaps(gaps: readonly SelectionGap[]): SelectionGap[] {
  const sorted = [...gaps].sort((a, b) =>
    BigInt(a.previousSeq) < BigInt(b.previousSeq)
      ? -1
      : BigInt(a.previousSeq) > BigInt(b.previousSeq)
        ? 1
        : 0,
  );
  const merged: SelectionGap[] = [];
  for (const gap of sorted) {
    const previous = merged.at(-1);
    if (previous && BigInt(gap.previousSeq) < BigInt(previous.currentSeq)) {
      if (BigInt(gap.currentSeq) > BigInt(previous.currentSeq))
        previous.currentSeq = gap.currentSeq;
      previous.count = Number(BigInt(previous.currentSeq) - BigInt(previous.previousSeq) - 1n);
    } else
      merged.push({ ...gap, count: Number(BigInt(gap.currentSeq) - BigInt(gap.previousSeq) - 1n) });
  }
  return merged;
}
export type MessageSelectionItem =
  | { id: string; message: Message; gap?: never }
  | { id: string; gap: SelectionGap; message?: never };
export function messageSelectionItems(
  messages: readonly Message[],
  includeSingle = false,
  missingJumpSeq?: string | null,
): MessageSelectionItem[] {
  const items: MessageSelectionItem[] = [];
  let previous: Message | undefined;
  for (const message of messages) {
    const count =
      messageGapCount(previous, message, includeSingle) ||
      (previous && missingJumpSeq && isSeqBetween(missingJumpSeq, previous.msgSeq, message.msgSeq)
        ? 1
        : 0);
    if (count && previous?.msgSeq && message.msgSeq) {
      const gap = { previousSeq: previous.msgSeq, currentSeq: message.msgSeq, count };
      items.push({ id: selectionGapId(gap), gap });
    }
    items.push({ id: message.id, message });
    if (!isUnpositionedFailure(message)) previous = message;
  }
  return items;
}

export function selectionGapsBetween(
  previousSeq: string,
  currentSeq: string,
  messages: readonly Pick<Message, 'msgSeq'>[],
): SelectionGap[] {
  const first = BigInt(previousSeq),
    last = BigInt(currentSeq);
  const seqs = [
    ...new Set(
      messages.flatMap((message) =>
        message.msgSeq &&
        /^\d+$/.test(message.msgSeq) &&
        BigInt(message.msgSeq) > first &&
        BigInt(message.msgSeq) < last
          ? [message.msgSeq]
          : [],
      ),
    ),
  ]
    .map(BigInt)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const gaps: SelectionGap[] = [];
  let previous = first;
  for (const next of [...seqs, last]) {
    if (next > previous + 1n)
      gaps.push({
        previousSeq: previous.toString(),
        currentSeq: next.toString(),
        count: Number(next - previous - 1n),
      });
    previous = next;
  }
  return gaps;
}

export interface SelectionModifiers {
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}

/** Shift 以锚点选连续区间；Ctrl/⌘ + Shift 在原有选择上追加，其余点击切换单条。 */
export function selectMessageIds(
  current: ReadonlySet<string>,
  ordered: readonly string[],
  id: string,
  anchor: string | null,
  modifiers: SelectionModifiers = {},
): Set<string> {
  const next = new Set(
    modifiers.shiftKey && !modifiers.ctrlKey && !modifiers.metaKey ? [] : current,
  );
  if (modifiers.shiftKey) {
    const from = anchor === null ? -1 : ordered.indexOf(anchor);
    const to = ordered.indexOf(id);
    if (from >= 0 && to >= 0) {
      for (let index = Math.min(from, to); index <= Math.max(from, to); index++)
        next.add(ordered[index]!);
    } else next.add(id);
  } else if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

export function isLocalOutgoingMessage(message: Message): boolean {
  return Boolean(message.optimistic) || message.id.startsWith('optimistic-');
}

/** 同一条消息从本地回显 / 实时漫游过渡到正式入库记录时共用的稳定界面标识。 */
export function messageLogicalKey(
  message: Pick<Message, 'id' | 'outgoingId' | 'timelineKey'>,
): string {
  return message.outgoingId ?? message.timelineKey ?? message.id;
}

function verifiedMessageSeq(message: Message, privateChat: boolean): string | null {
  if (!message.msgSeq || !/^[1-9]\d*$/.test(message.msgSeq)) return null;
  if (privateChat && message.sourceFormat === 'protocol' && !message.ntSeqVerified) return null;
  return message.msgSeq;
}

/**
 * 在当前时间线中定位菜单或操作快照对应的最新消息。
 *
 * 本地乐观发送（`optimistic-*`）、实时代理行与漫游缓存（`roaming:*`）在 QQ 落库同步后
 * 会替换为新的 `id`，但会保留 `outgoingId` / `timelineKey` 或相同的协议定位字段。
 */
export function resolveLiveMessage(
  messages: readonly Message[],
  target: Message,
  privateChat: boolean,
): Message | undefined {
  const exact = messages.find((row) => row.id === target.id);
  if (exact) return exact;
  const aliased = messages.find(
    (row) =>
      (Boolean(row.outgoingId) &&
        (row.outgoingId === target.id || row.outgoingId === target.outgoingId)) ||
      (Boolean(target.outgoingId) && row.id === target.outgoingId) ||
      (Boolean(row.timelineKey) &&
        (row.timelineKey === target.id || row.timelineKey === target.timelineKey)) ||
      (Boolean(target.timelineKey) && row.id === target.timelineKey),
  );
  if (aliased) return aliased;
  if (grayTipOf(target)) return undefined;
  const seq = verifiedMessageSeq(target, privateChat);
  if (!seq) return undefined;
  const targetMsgId =
    target.msgId && target.msgId !== '0' && !isLocalOutgoingMessage(target) ? target.msgId : null;
  const targetRandom = target.msgRandom && target.msgRandom !== '0' ? target.msgRandom : null;
  return messages.find((row) => {
    if (grayTipOf(row) || verifiedMessageSeq(row, privateChat) !== seq) return false;
    if (targetMsgId && row.msgId === targetMsgId) return true;
    if (!targetRandom || row.msgRandom !== targetRandom) return false;
    if (target.senderUid && row.senderUid) return row.senderUid === target.senderUid;
    return row.senderId === target.senderId;
  });
}

export function outgoingActionBlockReason(message: Message): string | null {
  if (!isLocalOutgoingMessage(message)) return null;
  if (message.optimistic === 'sending') return '消息仍在发送中';
  if (message.optimistic !== 'sent' || message.optimisticRejected) return '消息尚未确认发送成功';
  return null;
}

export function selectedMessagesText(
  messages: readonly Message[],
  conversation: Conversation,
  user: User,
): string {
  const self = new Set(selfIdentityValues(user));
  return messages
    .map((message) => {
      const sender = resolveMessageSender(message, conversation, user);
      const elements = (
        message as Message & {
          qqElements?: Array<{ type?: string; data?: Record<string, unknown> }>;
        }
      ).qqElements;
      const body = message.body?.trim()
        ? message.body
        : previewNodesToText(
            previewNodes(
              {
                previewElements: (Array.isArray(elements) ? elements : []).map((element) => ({
                  ...element?.data,
                  kind: element?.type,
                  displayText: element?.data?.faceText,
                })),
              },
              self,
            ),
          ) || '[消息]';
      return plainMessageText({
        name: displayUserName(sender),
        uin: ['QQ', 'UIN'].includes(sender.identityLabel) ? sender.identityValue : undefined,
        time: new Date(message.createdAt),
        elements,
        body: message.body?.trim() || !elements?.length ? body : '',
        resolveSender: (uid, uin) => {
          const known = [
            user,
            ...(conversation.type === 'group' ? conversation.members : [conversation.otherUser]),
          ].find(
            (item) =>
              item && (item.id === uid || item.uid === uid || (uin && item.identityValue === uin)),
          );
          return known
            ? {
                name: displayUserName(known),
                uin: ['QQ', 'UIN'].includes(known.identityLabel) ? known.identityValue : undefined,
              }
            : undefined;
        },
      });
    })
    .join('\n\n');
}
