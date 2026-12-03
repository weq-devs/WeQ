/**
 * 频道发帖面板：正文（@ 成员 / 系统表情）、最多 9 张图片、AI 声明。
 * 图片在提交时按顺序上传，拿到引用后再发布，避免留下未使用的上传任务。
 */

import { useRef, useState } from 'react';
import { Loader2, Send, X } from 'lucide-react';
import { client } from '../trpc/client';
import { uploadGuildImages } from '../lib/guildUpload';
import { GuildRichEditor, type GuildRichEditorHandle } from './GuildRichEditor';
import { Modal } from './Dialog';
import { useToast } from './Toast.shared';
import '../styles/guild-compose.css';

export function GuildPostComposer({
  binding,
  guildId,
  channelId,
  channelName,
  onClose,
  onPublished,
}: {
  binding: { expectedAccountUin: string; expectedAccountConfigId: string };
  guildId: string;
  /** 当前论坛子频道；缺省时由服务端选频道的默认发帖子频道。 */
  channelId?: string;
  channelName?: string;
  onClose: () => void;
  onPublished: () => void;
}) {
  const editor = useRef<GuildRichEditorHandle>(null);
  const toast = useToast((state) => state.push);
  const [aiDeclaration, setAiDeclaration] = useState(false);
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState('');
  const [error, setError] = useState('');

  async function submit(): Promise<void> {
    if (busy) return;
    const draft = editor.current?.read();
    if (!draft) return;
    if (!draft.contents.length && !draft.images.length) {
      setError('写点内容再发布。');
      return;
    }
    if (draft.text.length > 2000) {
      setError('正文不能超过 2000 字。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const images = await uploadGuildImages({
        binding,
        guildId,
        files: draft.images,
        onProgress: (done, total) => setStage(`正在上传图片 ${done}/${total}`),
      });
      setStage('正在发布');
      await client.account.guild.post.mutate({
        ...binding,
        guild: guildId,
        ...(channelId ? { channelId } : {}),
        contents: draft.contents,
        images,
        ...(aiDeclaration ? { aiDeclaration: true } : {}),
      });
      toast({ tone: 'success', title: '帖子已发布' });
      onPublished();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
      setStage('');
    }
  }

  return (
    <Modal
      width={640}
      centered
      labelledBy="weq-guild-post-title"
      onClose={busy ? () => undefined : onClose}
      className="weq-guild-compose-modal"
    >
      <div className="weq-dialog weq-guild-compose">
        <header className="weq-guild-compose-head">
          <div>
            <h3 id="weq-guild-post-title">发布帖子</h3>
            {channelName && (
              <span className="weq-guild-compose-channel">发布到 #{channelName}</span>
            )}
          </div>
          <button
            type="button"
            className="weq-guild-compose-close"
            title="关闭"
            aria-label="关闭发帖"
            disabled={busy}
            onClick={onClose}
          >
            <X size={17} aria-hidden />
          </button>
        </header>
        <div className="weq-guild-compose-body">
          <GuildRichEditor
            ref={editor}
            binding={binding}
            guildId={guildId}
            placeholder="分享点什么…"
            disabled={busy}
            onSubmit={() => void submit()}
          />
          <label className="weq-guild-compose-ai">
            <input
              type="checkbox"
              checked={aiDeclaration}
              disabled={busy}
              onChange={(event) => setAiDeclaration(event.currentTarget.checked)}
            />
            本内容由 AI 生成
          </label>
          {error && (
            <p className="weq-guild-compose-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <footer className="weq-guild-compose-foot">
          <span className="weq-guild-compose-stage" role="status">
            {stage}
          </span>
          <button
            type="button"
            className="weq-guild-compose-submit"
            disabled={busy}
            onClick={() => void submit()}
          >
            {busy ? (
              <Loader2 size={15} className="weq-spin" aria-hidden />
            ) : (
              <Send size={15} aria-hidden />
            )}
            {busy ? '正在发布…' : '发布'}
          </button>
        </footer>
      </div>
    </Modal>
  );
}
