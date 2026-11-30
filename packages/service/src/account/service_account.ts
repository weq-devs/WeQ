/**
 * ServiceAccountService — QQ 服务号 (chatType 118) read-only accessor.
 *
 * 118 conversations live in dedicated tables: `service_assistant_contact` (roster)
 * and `service_assistant_msg_table` (messages, partitioned by `appId` == 40035).
 * 完整会话保留全部消息类型。
 */

import type { AccountSession } from '@weq/account';
import type { RenderC2cMsg } from './msg';
import type { C2cMsg } from '@weq/db';
import { feedConversationPreview } from './ark_feed';
import { toRenderElements } from './msg_view';
import { readonlyConversationPage, type ReadonlyPageRequest } from './readonly_conversation';
import { messageReadPosition, messageReadCursor } from '../common/client_preferences';

export interface ServiceAccountSummary {
  appId: string;
  displayName: string;
  avatarUrl: string | null;
  sendTime: bigint;
  prompt: string;
  latestReadPosition: string;
}

export class ServiceAccountService {
  constructor(private readonly session: AccountSession) {}

  /**
   * 列出已登记服务号，不按最新消息的元素类型筛选。
   */
  async listAccounts(): Promise<ServiceAccountSummary[]> {
    const contacts = await this.session.serviceAssistantContacts.listContacts();
    const out: ServiceAccountSummary[] = [];

    for (const c of contacts) {
      // Pull the real latest message (appId partition).
      const appId = c.appId;
      const latest = await this.session.serviceAssistantMsgs.listHistory(
        { appId },
        {
          min: -(1n << 63n),
          max: (1n << 63n) - 1n,
          descending: true,
          limit: 1,
          includeSeqless: true,
        },
      );
      const rendered = latest.map((msg: C2cMsg) => this.renderC2c(msg));
      const first = rendered[0];

      out.push({
        appId: String(appId),
        displayName: c.displayName,
        avatarUrl: c.avatarUrl || null,
        sendTime: first?.sendTime ?? 0n,
        prompt: first ? feedConversationPreview(first.elements) : '',
        latestReadPosition: first ? messageReadPosition(first) : '0:0:0',
      });
    }

    return out;
  }

  listMessages(appId: string, request: ReadonlyPageRequest) {
    return readonlyConversationPage(this.session, { kind: 'service', appId }, request);
  }
  countUnread(appId: string, readSeq: string) {
    return this.session.serviceAssistantMsgs.countIncomingAfter(
      { appId: BigInt(appId) },
      messageReadCursor(readSeq),
    );
  }

  private renderC2c(m: C2cMsg): RenderC2cMsg {
    return { ...m, elements: toRenderElements(m.elements) };
  }
}
