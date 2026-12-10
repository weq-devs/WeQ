import { datalineName, isDatalineUid } from '@weq/codec';
import { mutedFromNotifyLevel } from '@weq/service/notification-settings';
import type { AccountServices } from '../context/app_context';
import { recentContactToWire } from '../ipc/serde';

export type UnreadScope = 'all' | 'c2c' | 'group' | 'dataline';

const UNREAD_CHAT_TYPES = new Set([1, 2, 8, 134]);

function previewTextOf(preview: unknown): string {
  if (typeof preview === 'string') return preview.trim();
  if (
    preview &&
    typeof preview === 'object' &&
    'displayText' in preview &&
    typeof (preview as { displayText?: unknown }).displayText === 'string'
  ) {
    return (preview as { displayText: string }).displayText.trim();
  }
  return '';
}

function unreadKindOf(chatType: number, targetUid: string): 'c2c' | 'group' | 'dataline' | null {
  if (chatType === 2) return 'group';
  if (chatType === 8 || chatType === 134 || isDatalineUid(targetUid)) return 'dataline';
  if (chatType === 1) return 'c2c';
  return null;
}

export interface ListUnreadOptions {
  scope: UnreadScope;
  includeMuted: boolean;
  scanLimit: number;
  limit: number;
  formatTime: (sec: bigint | number) => string;
}

/**
 * 与桌面端共用同一套 `unreadInfo.getUnreadInfos` 单一未读来源，
 * 只读返回当前账号的未读会话列表、总未读数及重要提醒标记（@我/回复等）。
 */
export async function listUnreadConversationsForTool(
  svc: AccountServices,
  opts: ListUnreadOptions,
) {
  const scanCap = Math.min(256, Math.max(1, Math.floor(opts.scanLimit)));
  const contacts = await svc.recentContacts.getRecentContact(scanCap);

  const candidates = contacts
    .map((contact) => {
      const wire = recentContactToWire(contact);
      const chatType = Number(contact.chatType);
      const targetUid = wire.targetUid;
      const scopeKind = unreadKindOf(chatType, targetUid);
      if (!targetUid || !scopeKind || !UNREAD_CHAT_TYPES.has(chatType)) return null;
      if (opts.scope !== 'all' && scopeKind !== opts.scope) return null;
      return { contact, wire, chatType, targetUid, scopeKind };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  if (candidates.length === 0) {
    return {
      scope: opts.scope,
      includeMuted: opts.includeMuted,
      scannedConversations: contacts.length,
      unreadConversations: 0,
      totalUnreadCount: 0,
      returnedCount: 0,
      conversations: [],
      hint: '最近会话中没有匹配的未读记录。',
    };
  }

  const [unreadRows, allGroups] = await Promise.all([
    svc.unreadInfo.getUnreadInfos(
      candidates.map(({ chatType, targetUid }) => ({ chatType, uid: targetUid })),
      false,
      true,
    ),
    candidates.some((item) => item.scopeKind === 'group')
      ? svc.groupInfo.listAllGroups(500, 0).catch(() => [])
      : Promise.resolve([]),
  ]);

  const groupNameByCode = new Map(allGroups.map((g) => [g.groupCode.toString(), g.groupName]));
  const items: Array<Record<string, unknown>> = [];
  let totalUnreadCount = 0;
  let mutedUnreadConversations = 0;
  let readErrors = 0;

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    const unread = unreadRows[i];
    if (!unread) continue;
    if (unread.readError) {
      readErrors++;
      continue;
    }
    const count = typeof unread.unreadCount === 'number' ? unread.unreadCount : 0;
    if (count <= 0) continue;

    const notifyLevel =
      candidate.scopeKind === 'group'
        ? (unread.groupNotifyLevel ?? candidate.wire.notifyLevel)
        : undefined;
    const muted = candidate.scopeKind === 'group' ? mutedFromNotifyLevel(notifyLevel) : false;
    if (muted) mutedUnreadConversations++;
    if (!opts.includeMuted && muted) continue;

    totalUnreadCount += count;
    const name =
      candidate.scopeKind === 'group'
        ? groupNameByCode.get(candidate.targetUid) ||
          candidate.wire.targetDisplayName ||
          candidate.targetUid
        : candidate.scopeKind === 'dataline'
          ? datalineName(candidate.targetUid) ||
            candidate.wire.targetDisplayName ||
            candidate.targetUid
          : candidate.wire.targetRemark ||
            candidate.wire.targetDisplayName ||
            candidate.wire.senderNick ||
            candidate.targetUid;

    const highlights = unread.highlights ?? [];
    const highlightKinds = [...new Set(highlights.map((h) => h.kind))];
    const kind: 'c2c' | 'group' = candidate.scopeKind === 'group' ? 'group' : 'c2c';
    const lastPreview = previewTextOf(candidate.wire.preview);
    items.push({
      kind,
      sessionType: candidate.scopeKind,
      chatType: candidate.chatType,
      conv: candidate.targetUid,
      name,
      unreadCount: count,
      muted,
      ...(notifyLevel !== undefined ? { notifyLevel } : {}),
      pinned: candidate.wire.pinned,
      lastTime: opts.formatTime(candidate.contact.sendTime),
      ...(lastPreview ? { lastPreview: lastPreview.slice(0, 120) } : {}),
      ...(unread.readSeq ? { readSeq: unread.readSeq } : {}),
      ...(unread.latestSeq ? { latestSeq: unread.latestSeq } : {}),
      ...(highlightKinds.length > 0
        ? {
            highlights: highlights.slice(0, 5).map((h) => ({
              kind: h.kind,
              msgSeq: h.msgSeq.toString(),
              time: opts.formatTime(h.sendTime),
              text: h.text.slice(0, 80),
            })),
          }
        : {}),
    });
  }

  const sliced = items.slice(0, opts.limit);
  return {
    scope: opts.scope,
    includeMuted: opts.includeMuted,
    scannedConversations: contacts.length,
    unreadConversations: items.length,
    totalUnreadCount,
    ...(mutedUnreadConversations > 0 ? { mutedUnreadConversations } : {}),
    ...(readErrors > 0 ? { readErrors } : {}),
    returnedCount: sliced.length,
    hasMore: items.length > sliced.length,
    conversations: sliced,
    hint:
      items.length === 0
        ? opts.includeMuted
          ? '当前扫描范围内没有未读会话。'
          : mutedUnreadConversations > 0
            ? `未免打扰会话没有未读（另有 ${mutedUnreadConversations} 个免打扰群存在未读，可设 includeMuted=true 查看）。`
            : '当前扫描范围内没有未读会话。'
        : '按最近会话顺序返回；需要看具体内容时把 kind 与 conv 传给 get_messages（数据线传给 get_dataline_messages）。',
  };
}
