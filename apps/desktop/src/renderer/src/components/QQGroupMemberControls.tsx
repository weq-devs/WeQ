import { RefreshCw } from 'lucide-react';
import { useContext, useState } from 'react';
import { trpc } from '../trpc/client';
import { useQQWriteSession } from '../hooks/useQQWriteSession';
import { QQWriteResult, QQWriteTextRow } from './QQWriteControls';
import { useQQAutoRefresh } from '../hooks/useQQAutoRefresh';
import { groupMemberEditing } from '../lib/groupMemberEditing';
import { ContactRow } from './contactProfile/ContactRow';
import '../styles/group-member-edit.css';
import { RelationshipDirectoryContext, useGroupRelationship } from '../lib/contactRelationship';
import type { GroupMemberRole } from '../im-template/template/types';
import { ProfileInlineField as MemberProfileField } from './ProfileInlineField';

export function QQGroupMemberControls({
  groupCode,
  uid,
  profile,
  field = 'all',
}: {
  groupCode: string;
  uid: string;
  profile?: { card?: string; title?: string; role?: GroupMemberRole };
  field?: 'all' | 'card' | 'title';
}) {
  const [editing, setEditing] = useState<'群昵称' | '专属头衔' | null>(null);
  const session = useQQWriteSession(`member-entry:${groupCode}:${uid}`, true);
  const relationship = useGroupRelationship({ id: groupCode });
  const directory = useContext(RelationshipDirectoryContext);
  const current = directory?.groups.get(groupCode);
  const role = current?.listed ? current.role : null;
  const permissions = groupMemberEditing(
    role === 'owner' || role === 'admin' || role === 'member' ? role : null,
    profile?.role,
    directory?.selfUid === uid,
  );
  if (!/^u_[A-Za-z0-9_-]+$/.test(uid) || !/^[1-9]\d*$/.test(groupCode)) return null;
  if (!editing && profile)
    return (
      <div className="weq-qq-member-profile">
        {(
          [
            ['card', '群昵称', profile.card],
            ['title', '专属头衔', profile.title],
          ] as const
        )
          .filter(([key]) => field === 'all' || field === key)
          .map(([key, label, value]) => {
            const editable = relationship !== 'nonmember' && permissions[key];
            if (!value?.trim() && (!editable || !session.available))
              return <ContactRow key={label} label={label} value={null} />;
            // 已有值在权限未知时仍可点击读取；空值必须已有明确可编辑权限。
            const inspect = relationship !== 'nonmember' && (!current || editable);
            return (
              <ContactRow key={label} label={label}>
                {!inspect ? (
                  value
                ) : (
                  <button
                    type="button"
                    className="weq-contact-value"
                    aria-label={`查看${label}`}
                    disabled={!session.available}
                    onClick={() => setEditing(label)}
                  >
                    {value || `设置${label}`}
                  </button>
                )}
              </ContactRow>
            );
          })}
      </div>
    );
  return (
    <QQGroupMemberEditor
      key={`${groupCode}:${uid}`}
      groupCode={groupCode}
      uid={uid}
      profile={profile}
      initialField={editing}
      field={field}
    />
  );
}

export function QQGroupMemberEditor({
  groupCode,
  uid,
  field = 'all',
  profile,
  initialField,
}: {
  groupCode: string;
  uid: string;
  field?: 'all' | 'card' | 'title';
  initialField?: '群昵称' | '专属头衔' | null;
  profile?: { card?: string; title?: string };
}) {
  const session = useQQWriteSession(`member:${groupCode}:${uid}`);
  const groupId = Number(groupCode);
  const valid =
    /^u_[A-Za-z0-9_-]+$/.test(uid) &&
    /^[1-9]\d*$/.test(groupCode) &&
    Number.isSafeInteger(groupId) &&
    groupId > 0 &&
    groupId <= 0xffffffff;
  const autoRefresh = useQQAutoRefresh(Boolean(session.binding) && valid);
  const state = trpc.account.qqWrite.memberState.useQuery(
    {
      expectedAccountUin: session.binding?.expectedAccountUin ?? '',
      expectedAccountConfigId: session.binding?.expectedAccountConfigId ?? '',
      groupId,
      uid,
    },
    autoRefresh,
  );
  const card = trpc.account.qqWrite.groupMemberCard.useMutation();
  const title = trpc.account.qqWrite.groupSpecialTitle.useMutation();
  const matched = state.data?.uid === uid;
  const permissions = groupMemberEditing(
    matched ? state.data?.role : null,
    state.data?.targetRole,
    matched && state.data?.isSelf === true,
  );
  const disabled = !session.available || session.busy;
  if (!valid) return null;
  if (profile)
    return (
      <div
        className="weq-qq-member-profile"
        key={`${session.binding?.expectedAccountUin}:${session.binding?.expectedAccountConfigId}:${groupCode}:${uid}`}
      >
        {field !== 'title' ? (
          <MemberProfileField
            label="群昵称"
            initialEditing={initialField === '群昵称'}
            initial={matched ? (state.data?.card ?? '') : (profile.card ?? '')}
            editable={matched && permissions.card}
            disabled={disabled}
            onSave={(value) =>
              session.run(
                (binding) => card.mutateAsync({ ...binding, groupId, targetUid: uid, card: value }),
                undefined,
                {
                  groupCode,
                  memberUid: uid,
                  readbackSuccessText: value ? '群昵称已保存' : '群昵称已清空',
                  readback: async () => {
                    const updated = await state.refetch();
                    if (updated.error) throw updated.error;
                    return updated.data?.card === value;
                  },
                },
              )
            }
          />
        ) : null}
        {field !== 'card' ? (
          <MemberProfileField
            label="专属头衔"
            initialEditing={initialField === '专属头衔'}
            initial={matched ? (state.data?.title ?? '') : (profile.title ?? '')}
            editable={matched && permissions.title}
            disabled={disabled}
            onSave={(value) =>
              session.run(
                (binding) =>
                  title.mutateAsync({ ...binding, groupId, targetUid: uid, title: value }),
                undefined,
                {
                  groupCode,
                  memberUid: uid,
                  readbackSuccessText: value ? '专属头衔已保存' : '专属头衔已清空',
                  readback: async () => {
                    const updated = await state.refetch();
                    if (updated.error) throw updated.error;
                    return updated.data?.title === value;
                  },
                },
              )
            }
          />
        ) : null}
        <QQWriteResult result={session.result} />
        {state.error ? (
          <p role="alert" className="weq-qq-write-result">
            {state.error.message}
            <button
              type="button"
              className="weq-set-iconbtn"
              aria-label="重试读取成员权限"
              title="重试读取成员权限"
              disabled={state.isFetching || !session.binding}
              onClick={() => void state.refetch()}
            >
              <RefreshCw size={15} />
            </button>
          </p>
        ) : null}
      </div>
    );
  if (
    !matched ||
    (field === 'all' ? !permissions.card && !permissions.title : !permissions[field])
  ) {
    if (state.error)
      return (
        <p role="alert" className="weq-qq-write-result">
          {state.error.message}
          <button
            type="button"
            className="weq-set-iconbtn"
            title="重试读取成员权限"
            aria-label="重试读取成员权限"
            disabled={state.isFetching || !session.binding}
            onClick={() => void state.refetch()}
          >
            <RefreshCw size={15} />
          </button>
        </p>
      );
    return field === 'title' && matched ? (
      <p role="status" className="weq-qq-write-result">
        当前角色不能修改该成员头衔
      </p>
    ) : (
      <QQWriteResult result={session.result} />
    );
  }
  return (
    <section
      className={`weq-qq-write-panel weq-qq-member-editor${field === 'all' ? ' weq-qq-member-edit' : ''}`}
      aria-label="群成员资料编辑"
    >
      {field === 'all' && permissions.title && (
        <h4 className="weq-qq-member-edit-title">群昵称与头衔</h4>
      )}
      <QQWriteResult result={session.result} />
      {state.error && <p role="alert">{state.error.message}</p>}
      <div
        key={`${session.binding?.expectedAccountUin}:${session.binding?.expectedAccountConfigId}:${groupCode}:${uid}`}
      >
        {field !== 'title' && permissions.card && (
          <QQWriteTextRow
            label="群昵称"
            initial={state.data?.card ?? null}
            disabled={disabled}
            maxLength={256}
            onSave={(value) =>
              session.run(
                (binding) => card.mutateAsync({ ...binding, groupId, targetUid: uid, card: value }),
                undefined,
                {
                  groupCode,
                  memberUid: uid,
                  readbackSuccessText: value ? '群昵称已保存' : '群昵称已清空',
                  readback: async () => {
                    const updated = await state.refetch();
                    if (updated.error) throw updated.error;
                    return updated.data?.card === value;
                  },
                },
              )
            }
          />
        )}
        {field !== 'card' && permissions.title && (
          <QQWriteTextRow
            label="专属头衔"
            initial={state.data?.title ?? null}
            disabled={disabled}
            maxLength={256}
            onSave={(value) =>
              session.run(
                (binding) =>
                  title.mutateAsync({ ...binding, groupId, targetUid: uid, title: value }),
                undefined,
                {
                  groupCode,
                  memberUid: uid,
                  readbackSuccessText: value ? '专属头衔已保存' : '专属头衔已清空',
                  readback: async () => {
                    const updated = await state.refetch();
                    if (updated.error) throw updated.error;
                    return updated.data?.title === value;
                  },
                },
              )
            }
          />
        )}
      </div>
    </section>
  );
}
