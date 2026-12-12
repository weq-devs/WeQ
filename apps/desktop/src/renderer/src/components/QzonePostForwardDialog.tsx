import type { ReactNode } from 'react';
import { client } from '../trpc/client';
import { notificationSource } from '../lib/notificationNavigation.shared';
import { QzoneForwardDialog } from './QzoneForwardDialog';
import { useQQAction } from './qq-actions/shared.shared';

/** 仅打开转发框时建立写入会话，不给信息流每条动态增加账号轮询。 */
export function QzonePostForwardDialog({
  selfUin,
  hostUin,
  tid,
  originalPost,
  previousContent,
  onClose,
  children,
}: {
  selfUin: string;
  hostUin: string;
  tid: string;
  originalPost?: { uin: string; tid: string };
  previousContent: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const action = useQQAction(`qzone-forward:${hostUin}:${tid}`);
  return (
    <QzoneForwardDialog
      previousContent={previousContent}
      onClose={onClose}
      disabled={action.disabled}
      submit={async (reason) => {
        const sentAt = Math.floor(Date.now() / 1000);
        const sources = [{ uin: hostUin, tid }];
        // QQ 会把多次转发的新说说直接关联到最初的原帖。
        if (originalPost?.uin && originalPost.tid) sources.push(originalPost);
        let accepted = false;
        const completed = await action.perform(
          async (binding) => {
            const result = await client.account.qqActions.qzoneForward.mutate({
              ...binding,
              hostUin,
              tid,
              reason,
            });
            accepted = result.state === 'accepted' || result.state === 'confirmed';
            return result;
          },
          undefined,
          undefined,
          {
            readback: async () => {
              const page = await client.account.qzone.posts.query({
                selfUin,
                hostUin: selfUin,
                offset: 0,
                requestId: crypto.randomUUID(),
              });
              return page.list.some((entry) => {
                const { repost } = entry;
                return (
                  Boolean(entry.tid) &&
                  !(hostUin === selfUin && entry.tid === tid) &&
                  entry.time >= sentAt - 5 &&
                  entry.content === reason &&
                  repost !== undefined &&
                  sources.some((source) => source.uin === repost.uin && source.tid === repost.tid)
                );
              });
            },
            readbackSuccessText: () => '转发已完成',
            source: notificationSource(
              { kind: 'qzone', target: { kind: 'space', uin: selfUin } },
              '查看我的空间',
            ),
          },
        );
        if (!completed || !accepted) throw new Error('转发结果未确认，请核对后刷新。');
      }}
    >
      {children}
    </QzoneForwardDialog>
  );
}
