/**
 * RecentContactService — the recent-conversations list for one account.
 *
 * 合并 QQ 会话摘要与已确认发送的本地缓存，不写 QQ 数据库。返回结构化的
 * `RecentContact[]` (newest first); bigint timestamps are handled at the
 * IPC/JSON boundary by the caller.
 */

import type { AccountSession } from '@weq/account';
import {
  ChatType,
  classifyChatType,
  compareMessageOrder,
  datalineName,
  isDatalineUid,
  type PreviewElement,
} from '@weq/codec';
import type { RecentContact, RecentContactTop } from '@weq/db';
import type { GapFetchedMessage } from './gap_history';
import { elementToText } from './export/element_text';

function syntheticDatalineContact(message: GapFetchedMessage): RecentContact {
  return {
    chatType: 'KCHATTYPEDATALINE',
    targetUid: message.conv,
    targetUin: BigInt(message.senderUin || 0),
    msgSeq: 0n,
    sendTime: 0n,
    senderUid: message.senderUid,
    preview: null,
    senderDisplayName: '',
    senderNick: '',
    senderRemark: '',
    targetDisplayName: datalineName(message.conv) ?? '',
    targetRemark: '',
    targetAvatar: '',
    targetGroupNick: '',
    topTime: 0n,
    pinned: false,
    notifyLevel: 0,
    tempSourceGroupCode: 0n,
  };
}

function applySentPreview(
  row: RecentContact,
  latest: ReadonlyMap<string, GapFetchedMessage>,
  summaryOnly = false,
): RecentContact {
  const kind = classifyChatType(row.chatType);
  const cacheKind = kind === 'direct' || kind === 'dataline' ? 'c2c' : kind;
  const message = latest.get(`${cacheKind}:${row.targetUid}`);
  if (!message) return row;
  if (kind === 'dataline') {
    if (BigInt(message.sendTime) <= row.sendTime) return row;
  } else if (BigInt(message.msgSeq) <= row.msgSeq || BigInt(message.sendTime) < row.sendTime) {
    return row;
  }
  const elements: PreviewElement[] = summaryOnly
    ? []
    : message.elements.map((element) =>
        element.type === 'face'
          ? { kind: 'face', faceId: element.data.faceId, faceText: element.data.faceText }
          : { kind: 'text', textContent: elementToText(element) },
      );
  return {
    ...row,
    sendTime: BigInt(message.sendTime),
    senderUid: message.senderUid,
    senderDisplayName: '',
    senderNick: '',
    // 未读水位仍以 QQ 的真实 msgSeq 为准。
    preview: elements[0] ? { ...elements[0], previewElements: elements } : null,
  };
}

export class RecentContactService {
  constructor(
    private readonly session: AccountSession,
    private readonly latestSent?: () => Promise<GapFetchedMessage[]>,
  ) {}

  private async sentPreviews() {
    let sent: GapFetchedMessage[] = [];
    try {
      sent = (await this.latestSent?.()) ?? [];
    } catch (error) {
      console.warn('[RecentContact] 读取已发送摘要失败，保留 QQ 会话列表', error);
    }
    const latest = new Map<string, GapFetchedMessage>();
    for (const message of sent) {
      if (!message.localSent || (message.kind === 'c2c' && !message.ntSeqVerified)) continue;
      const key = `${message.kind}:${message.conv}`;
      const previous = latest.get(key);
      if (!previous || compareMessageOrder(message, previous) > 0) latest.set(key, message);
    }
    return { latest, targets: [...new Set(sent.map((row) => row.conv))] };
  }

  /** Recent conversations, newest first. Defaults to 200. */
  async getRecentContact(
    limit = 200,
    offset = 0,
    opts: { excludeChatTypes?: readonly number[]; summaryOnly?: boolean } = {},
  ): Promise<RecentContact[]> {
    const sent = await this.sentPreviews();
    if (!sent.latest.size) return this.session.recentContacts.getRecentContact(limit, offset, opts);
    // 摘要只会向前移动：读取原始前缀并精确补入发送目标即可，不必每页扫描完整列表。
    const [prefix, targets] = await Promise.all([
      this.session.recentContacts.getRecentContact(limit < 0 ? -1 : offset + limit, 0, opts),
      limit < 0
        ? Promise.resolve([])
        : this.session.recentContacts.getByTargetUids(sent.targets, opts),
    ]);
    const byId = new Map(prefix.map((row) => [`${row.chatType}:${row.targetUid}`, row]));
    for (const row of targets) {
      const type =
        typeof row.chatType === 'number'
          ? row.chatType
          : ChatType[row.chatType as keyof typeof ChatType];
      const kind = classifyChatType(row.chatType);
      if (
        (kind !== 'direct' && kind !== 'group' && kind !== 'dataline') ||
        (type !== undefined && opts.excludeChatTypes?.includes(type))
      )
        continue;
      byId.set(`${row.chatType}:${row.targetUid}`, row);
    }
    if (!opts.excludeChatTypes?.includes(ChatType.KCHATTYPEDATALINE)) {
      const presentUids = new Set(Array.from(byId.values(), (row) => row.targetUid));
      for (const message of sent.latest.values()) {
        if (message.kind !== 'c2c' || !isDatalineUid(message.conv) || presentUids.has(message.conv))
          continue;
        byId.set(`KCHATTYPEDATALINE:${message.conv}`, syntheticDatalineContact(message));
        presentUids.add(message.conv);
      }
    }
    const merged = Array.from(byId.values(), (row) =>
      applySentPreview(row, sent.latest, opts.summaryOnly),
    );
    merged.sort((a, b) => (a.sendTime === b.sendTime ? 0 : a.sendTime > b.sendTime ? -1 : 1));
    return limit < 0 ? merged.slice(offset) : merged.slice(offset, offset + limit);
  }

  /** Total count matching {@link getRecentContact} (same exclusion rules). */
  countRecentContact(opts: { excludeChatTypes?: readonly number[] } = {}): Promise<number> {
    return this.session.recentContacts.countRecentContact(opts);
  }

  /** 置顶会话，最近置顶的在前。 */
  getTopContacts(): Promise<RecentContactTop[]> {
    return this.session.recentContactTops.getTopContacts();
  }

  getByTargetUids(ids: readonly string[]): Promise<RecentContact[]> {
    return this.session.recentContacts.getByTargetUids(ids);
  }

  async readPreviewTargets(ids: readonly string[]): Promise<RecentContact[]> {
    const [rows, sent] = await Promise.all([this.getByTargetUids(ids), this.sentPreviews()]);
    const present = new Set(rows.map((row) => row.targetUid));
    const extra = ids.flatMap((id) => {
      if (present.has(id) || !isDatalineUid(id)) return [];
      const message = sent.latest.get(`c2c:${id}`);
      return message ? [syntheticDatalineContact(message)] : [];
    });
    return [...rows, ...extra].map((row) => applySentPreview(row, sent.latest));
  }

  /**
   * 有草稿的会话 → 草稿时间（targetUid -> unix 秒）。读的是
   * `recent_contact_v3_table."41108"`（草稿表 `40050` 的跨表镜像），只返回
   * `41108 > 0` 的行。前端拿它和最后消息时间取最大值给会话排序。
   */
  listDraftTimes(): Promise<Map<string, bigint>> {
    return this.session.recentContacts.listDraftTimes();
  }
}
