/**
 * DeletedMsgStore — WeQ's per-account record of which messages *it* deleted.
 *
 * WeQ's message delete mirrors QQ's own recall: it rewrites the 40011/40012
 * type columns to `(1,1)` in place, leaving the 40800 body untouched (see
 * `MsgService.deleteMessage`). That keeps the row where it is — so the deleted
 * set can't be recovered from the DB alone, and QQ's *own* recalls are also
 * `(1,1)`, indistinguishable at the row level.
 *
 * This store is the authority for both problems: it remembers, per msgId, the
 * ORIGINAL 40011/40012 (so restore can write them back) plus the conversation
 * it belongs to (so the "deleted messages" list and the in-chat overlay can be
 * scoped to one conversation). One JSON file per account, keyed by msgId.
 *
 * Modeled on the AgentLab JSON stores (load on construct, persist after each
 * mutation)。恢复记录属于权威数据，落盘失败必须阻断消息删除。
 *
 * sent-cache 来源与键保留历史命名，现在覆盖全部漫游缓存；hidden 仅控制隐藏，
 * 不丢弃可恢复内容。同一消息跨缓存格式共用删除身份。
 */

import { JsonStore } from '../common/json_store';
import type { GapFetchedMessage } from './gap_history';

export type DeletedMsgRecord = {
  /** Which table holds it — chooses the c2c/dataline vs group restore path. */
  kind: 'c2c' | 'group';
  /** Conversation key: peer uid (c2c) or group code (group). */
  conv: string;
  /** Unix seconds when WeQ deleted it. */
  deletedAt: number;
  hidden?: boolean;
} & (
  | { source?: 'qq'; origMsgType: string; origSubType: string }
  | { source: 'sent-cache'; messageId: string }
);

export class DeletedMsgStore {
  private readonly store: JsonStore<Record<string, DeletedMsgRecord>>;

  constructor(filePath: string) {
    this.store = new JsonStore(filePath, () => ({}), {
      strict: true,
      normalize: (raw) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw))
          throw new Error('删除恢复记录结构无效');
        for (const entry of Object.values(raw as Record<string, unknown>)) {
          if (!entry || typeof entry !== 'object') throw new Error('删除恢复记录条目无效');
          const value = entry as Record<string, unknown>;
          if (
            (value.kind !== 'c2c' && value.kind !== 'group') ||
            typeof value.conv !== 'string' ||
            typeof value.deletedAt !== 'number'
          )
            throw new Error('删除恢复记录条目无效');
          if (value.source === 'sent-cache') {
            if (typeof value.messageId !== 'string') throw new Error('缓存删除身份无效');
          } else if (
            (value.source !== undefined && value.source !== 'qq') ||
            typeof value.origMsgType !== 'string' ||
            !/^-?\d+$/.test(value.origMsgType) ||
            typeof value.origSubType !== 'string' ||
            !/^-?\d+$/.test(value.origSubType)
          )
            throw new Error('删除恢复原始类型无效');
        }
        return raw as Record<string, DeletedMsgRecord>;
      },
    });
  }

  /** The record for a msgId, or undefined if WeQ never deleted it. */
  get(msgId: string): DeletedMsgRecord | undefined {
    return this.store.data[msgId];
  }

  /** Remember a delete (original type columns + conversation). Persists. */
  add(msgId: string, rec: DeletedMsgRecord): void {
    const next = { ...this.store.data };
    if (rec.source === 'sent-cache') {
      const match = /^roaming:(?:(?:native|protocol):)?([1-9]\d*):(-?\d+)$/.exec(rec.messageId);
      if (match)
        for (const format of ['', 'native:', 'protocol:']) {
          delete next[
            DeletedMsgStore.cachedKey(
              rec.kind,
              rec.conv,
              `roaming:${format}${match[1]}:${match[2]}`,
            )
          ];
        }
    }
    next[msgId] = rec;
    this.store.replace(next);
  }

  /** Forget a delete (on restore). Persists. No-op if absent. */
  remove(msgId: string): void {
    if (this.store.data[msgId] === undefined) return;
    const next = { ...this.store.data };
    delete next[msgId];
    this.store.replace(next);
  }

  /** msgIds WeQ deleted in one conversation (matched by kind + conv). */
  listIds(kind: 'c2c' | 'group', conv: string): string[] {
    return Object.keys(this.store.data).flatMap((id) => {
      const r = this.store.data[id];
      return r !== undefined && r.kind === kind && r.conv === conv
        ? [r.source === 'sent-cache' ? r.messageId : id]
        : [];
    });
  }

  listHiddenIds(kind: 'c2c' | 'group', conv: string): string[] {
    return this.listIds(kind, conv).filter((id) =>
      id.startsWith('roaming:')
        ? this.get(DeletedMsgStore.cachedKey(kind, conv, id))?.hidden
        : this.get(id)?.hidden,
    );
  }

  static cachedKey(kind: 'c2c' | 'group', conv: string, messageId: string): string {
    // 保留旧键，已有自发缓存删除记录无需迁移。
    return `sent-cache:${JSON.stringify([kind, conv, messageId])}`;
  }

  /** 仅成功重新拉取的隐藏记录恢复；同一消息跨缓存格式仍是一次恢复。 */
  restoreFetched(messages: readonly GapFetchedMessage[]): void {
    const received = new Set(
      messages.map((row) => JSON.stringify([row.kind, row.conv, row.msgSeq, row.msgId])),
    );
    let changed = false;
    const next = { ...this.store.data };
    for (const [key, record] of Object.entries(this.store.data)) {
      if (record.source !== 'sent-cache' || !record.hidden) continue;
      const match = /^roaming:(?:(?:native|protocol):)?(\d+):(-?\d+)$/.exec(record.messageId);
      if (match && received.has(JSON.stringify([record.kind, record.conv, match[1], match[2]]))) {
        delete next[key];
        changed = true;
      }
    }
    if (changed) this.store.replace(next);
  }

  private hasCachedRecord(message: GapFetchedMessage, hiddenOnly = false): boolean {
    return ['', 'native:', 'protocol:'].some((format) => {
      const record = this.get(
        DeletedMsgStore.cachedKey(
          message.kind,
          message.conv,
          `roaming:${format}${message.msgSeq}:${message.msgId}`,
        ),
      );
      return !!record && (!hiddenOnly || record.hidden === true);
    });
  }

  isDeletedCached(message: GapFetchedMessage): boolean {
    return this.hasCachedRecord(message);
  }

  isHiddenCached(message: GapFetchedMessage): boolean {
    return this.hasCachedRecord(message, true);
  }
}
