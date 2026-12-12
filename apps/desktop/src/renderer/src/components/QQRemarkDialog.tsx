import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import type { RoamingTarget } from '@weq/service';
import { trpc } from '../trpc/client';
import { useQQWriteSession } from '../hooks/useQQWriteSession';
import { Modal } from './Dialog';
import { useDialog } from './Dialog.shared';
import { QQWriteResult, QQWriteTextRow } from './QQWriteControls';
import { withQQAccountScope } from './qq-actions/shared.shared';
import '../styles/qq-remark.css';

function QQRemarkDialogBody({ target, onClose }: { target: RoamingTarget; onClose: () => void }) {
  const session = useQQWriteSession(`remark:${target.kind}:${target.conv}`);
  const cache = useQueryClient();
  const confirm = useDialog((state) => state.confirm);
  const [dirty, setDirty] = useState(false);
  const state = trpc.account.qqWrite.peerState.useQuery(
    {
      ...session.binding!,
      target:
        target.kind === 'group'
          ? { kind: 'group', groupId: Number(target.conv) }
          : { kind: 'c2c', uid: target.conv },
    },
    { enabled: Boolean(session.binding), staleTime: 0, refetchOnMount: 'always' },
  );
  const friend = trpc.account.qqWrite.friendRemark.useMutation();
  const friendState = trpc.account.qqWrite.friendRemarkState.useQuery(
    { ...session.binding!, uid: target.conv },
    {
      enabled: target.kind === 'c2c' && session.available,
      staleTime: 0,
      refetchOnWindowFocus: false,
      retry: false,
    },
  );
  const group = trpc.account.qqWrite.groupRemark.useMutation();
  const label = target.kind === 'group' ? '群备注' : '好友备注';
  async function close() {
    if (session.busy) return;
    if (
      dirty &&
      !(await confirm('放弃备注修改？', '尚未保存的备注将不会提交到 QQ。', { danger: 'outline' }))
    )
      return;
    onClose();
  }
  return (
    <Modal
      title={`修改${label}`}
      onClose={() => void close()}
      width={440}
      className="weq-qq-remark-dialog"
      presentation="popover"
    >
      <header className="weq-qq-remark-head">
        <div>
          <strong>修改{label}</strong>
          <span>{target.name}</span>
        </div>
        <button
          type="button"
          className="weq-set-iconbtn"
          title="关闭"
          aria-label="关闭备注编辑"
          disabled={session.busy}
          onClick={() => void close()}
        >
          <X size={18} />
        </button>
      </header>
      <div className="weq-set weq-qq-remark-body">
        {state.error && <p role="alert">{state.error.message}</p>}
        {target.kind === 'c2c' && friendState.error && (
          <p role="alert">{friendState.error.message}</p>
        )}
        {!session.available && <p role="status">QQ 在线能力未就绪</p>}
        {session.binding && state.isLoading && <p role="status">正在读取备注…</p>}
        {state.data && (
          <QQWriteTextRow
            label={label}
            initial={
              target.kind === 'c2c' && friendState.data
                ? friendState.data.remark
                : state.data.remark
            }
            autoFocus
            onDirtyChange={setDirty}
            disabled={
              !session.available || session.busy || (target.kind === 'c2c' && !state.data.friend)
            }
            onSave={async (remark) => {
              const ok = await session.run(
                (binding) =>
                  target.kind === 'group'
                    ? group.mutateAsync({ ...binding, groupId: Number(target.conv), remark })
                    : friend.mutateAsync({ ...binding, uid: target.conv, remark }),
                undefined,
                {
                  profileUid: target.kind === 'c2c' ? target.conv : undefined,
                  groupCode: target.kind === 'group' ? target.conv : undefined,
                  readbackSuccessText: remark ? '备注已保存' : '备注已清空',
                  readback: async () => {
                    if (target.kind === 'c2c') {
                      const updated = await friendState.refetch();
                      if (updated.error) throw updated.error;
                      return updated.data != null && (updated.data.remark ?? '') === remark;
                    }
                    const updated = await state.refetch();
                    if (updated.error) throw updated.error;
                    return updated.data != null && (updated.data.remark ?? '') === remark;
                  },
                },
              );
              if (ok) {
                void cache.invalidateQueries({
                  queryKey: [
                    'contact-cloud-name',
                    session.binding,
                    target.kind === 'group' ? 'group' : 'user',
                    ...(target.kind === 'group' ? [target.conv] : []),
                  ],
                });
                if (target.kind === 'group') {
                  void cache.invalidateQueries({ queryKey: ['group-profile'] });
                  void cache.invalidateQueries({ queryKey: ['group-profile-name'] });
                }
              }
              return ok;
            }}
          />
        )}
        <QQWriteResult result={session.result} />
      </div>
    </Modal>
  );
}
export const QQRemarkDialog = withQQAccountScope(QQRemarkDialogBody);
