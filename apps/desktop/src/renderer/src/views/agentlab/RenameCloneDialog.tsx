import { useId, useState, type ReactElement } from 'react';
import { Save } from 'lucide-react';
import { Modal } from '../../components/Dialog';
import { trpc } from '../../trpc/client';
import '../../styles/friend-directory.css';

export interface RenameCloneTarget {
  kind: 'persona' | 'group';
  id: string;
  name: string;
}

export function RenameCloneDialog({
  target,
  onClose,
}: {
  target: RenameCloneTarget;
  onClose: () => void;
}): ReactElement {
  const titleId = useId();
  const utils = trpc.useUtils();
  const updatePersona = trpc.account.updateAgentLabPersona.useMutation();
  const renameGroup = trpc.account.renameAgentLabGroup.useMutation();
  const [name, setName] = useState(target.name);
  const [error, setError] = useState('');
  const busy = updatePersona.isLoading || renameGroup.isLoading;
  const trimmed = name.trim();
  const label = target.kind === 'group' ? '群聊名称' : '克隆体名称';
  const title = target.kind === 'group' ? '重命名克隆群聊' : '重命名克隆体';

  async function submit(): Promise<void> {
    if (!trimmed || busy) return;
    if (trimmed === target.name.trim()) {
      onClose();
      return;
    }
    setError('');
    try {
      if (target.kind === 'persona') {
        const result = await updatePersona.mutateAsync({ personaId: target.id, name: trimmed });
        if (!result) throw new Error('克隆体已不存在');
        await Promise.all([
          utils.account.listAgentLabPersonas.invalidate(),
          utils.account.getAgentLabPersonaDetail.invalidate(),
          utils.account.listAgentLabGroups.invalidate(),
          utils.account.getAgentLabGroupDetail.invalidate(),
          utils.account.generatedConversations.invalidate(),
        ]);
      } else {
        await renameGroup.mutateAsync({ groupId: target.id, name: trimmed });
        await Promise.all([
          utils.account.listAgentLabGroups.invalidate(),
          utils.account.getAgentLabGroupDetail.invalidate({ groupId: target.id }),
          utils.account.generatedConversations.invalidate(),
        ]);
      }
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  return (
    <Modal
      centered
      width={400}
      labelledBy={titleId}
      onClose={() => {
        if (!busy) onClose();
      }}
      className="weq-friend-directory-editor"
      title={title}
    >
      <header>
        <h3 id={titleId}>{title}</h3>
      </header>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <label>
          {label}
          <input
            className="weq-set-input"
            autoFocus
            required
            maxLength={64}
            disabled={busy}
            value={name}
            placeholder={target.kind === 'group' ? '输入新的群聊名称' : '输入新的克隆体名称'}
            onChange={(event) => {
              setName(event.target.value);
              if (error) setError('');
            }}
          />
        </label>
        {error ? <p role="alert">{error}</p> : null}
        <footer>
          <button
            className="weq-set-btn weq-set-btn-soft"
            type="button"
            disabled={busy}
            onClick={onClose}
          >
            取消
          </button>
          <button
            className="weq-set-btn weq-set-btn-primary"
            type="submit"
            disabled={busy || !trimmed}
          >
            <Save size={15} />
            {busy ? '正在保存' : '保存'}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
