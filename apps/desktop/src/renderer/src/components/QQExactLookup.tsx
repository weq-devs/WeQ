import { useId, useState } from 'react';
import { AlertCircle, Hash, Loader2, Search, UserRound, UsersRound } from 'lucide-react';
import { trpc } from '../trpc/client';
import { useQQWriteSession } from '../hooks/useQQWriteSession';
import { avatarFromGroupCode, avatarFromUin } from '../lib/avatarResolver';
import { AvatarPicture } from './AvatarPicture';
import { Modal } from './Dialog';
import { QQLevel } from './QQLevel';
import { withQQAccountScope } from './qq-actions/shared.shared';
import '../styles/friend-directory.css';
import '../styles/qq-exact-lookup.css';

export type QQExactLookupKind = 'user' | 'group';
function QQExactLookupBody({
  kind,
  initial = '',
  onClose,
}: {
  kind: QQExactLookupKind;
  initial?: string;
  onClose: () => void;
}) {
  const session = useQQWriteSession('exact-lookup');
  const titleId = useId();
  const resultId = useId();
  const [number, setNumber] = useState(initial);
  const [submitted, setSubmitted] = useState<{ kind: 'user' | 'group'; target: string } | null>(
    null,
  );
  const valid = /^[1-9]\d{0,9}$/.test(number) && BigInt(number) <= 0xffffffffn;
  const numberLabel = kind === 'group' ? '群号' : 'QQ 号';
  const title = `${numberLabel}搜索`;
  const LookupIcon = kind === 'group' ? UsersRound : UserRound;
  const result = trpc.account.qqWrite.exactProfile.useQuery(
    { ...session.binding!, kind: submitted?.kind ?? kind, target: submitted?.target ?? '' },
    {
      enabled: session.available && Boolean(submitted),
      retry: false,
      staleTime: 0,
      refetchOnWindowFocus: false,
    },
  );
  const profile = submitted && !result.isFetching && !result.error ? result.data : undefined;
  const isGroup = profile?.kind === 'group';
  return (
    <Modal
      centered
      width={440}
      labelledBy={titleId}
      title={title}
      className="weq-friend-directory-editor weq-exact-lookup"
      onClose={onClose}
    >
      <header>
        <span className="weq-exact-lookup-title-icon" aria-hidden>
          <LookupIcon size={20} />
        </span>
        <h3 id={titleId}>{title}</h3>
      </header>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (valid && session.available && !result.isFetching) {
            setSubmitted({ kind, target: number });
            if (submitted?.kind === kind && submitted.target === number) void result.refetch();
          }
        }}
      >
        <label>
          {numberLabel}
          <span className="weq-exact-lookup-field">
            <Hash size={16} aria-hidden />
            <input
              autoFocus
              inputMode="numeric"
              className="weq-set-input weq-number weq-number-inherit"
              placeholder={kind === 'group' ? '输入群号' : '输入 QQ 号'}
              autoComplete="off"
              maxLength={10}
              required
              value={number}
              onChange={(event) => {
                setNumber(event.target.value.replace(/\D/g, ''));
                setSubmitted(null);
              }}
            />
          </span>
        </label>
        {!session.available && (
          <p className="weq-directory-feedback" role="status">
            <AlertCircle size={16} aria-hidden />
            <span>QQ 在线能力未就绪</span>
          </p>
        )}
        {result.error && submitted && !result.isFetching && (
          <p className="weq-directory-feedback" role="alert">
            <AlertCircle size={16} aria-hidden />
            <span>{result.error.message}</span>
          </p>
        )}
        {profile && (
          <section className="weq-exact-lookup-result" aria-labelledby={resultId}>
            <AvatarPicture
              className="weq-exact-lookup-avatar"
              group={isGroup}
              src={isGroup ? avatarFromGroupCode(profile.id, 100) : avatarFromUin(profile.id, 100)}
            />
            <div>
              <h4 id={resultId}>{profile.name || (isGroup ? '群资料' : '用户资料')}</h4>
              <dl>
                <dt>{isGroup ? '群号' : 'QQ 号'}</dt>
                <dd className="weq-number weq-number-inherit">{profile.id}</dd>
                {profile.level !== null && (
                  <>
                    <dt>QQ 等级</dt>
                    <dd>
                      <QQLevel level={profile.level} />
                    </dd>
                  </>
                )}
                {profile.category && (
                  <>
                    <dt>群分类</dt>
                    <dd>{profile.category}</dd>
                  </>
                )}
              </dl>
            </div>
          </section>
        )}
        <footer>
          <button type="button" className="weq-set-btn" onClick={onClose}>
            取消
          </button>
          <button
            className="weq-set-btn weq-set-btn-primary"
            type="submit"
            disabled={!valid || !session.available || result.isFetching}
          >
            {result.isFetching ? (
              <Loader2 size={16} className="animate-spin" aria-hidden />
            ) : (
              <Search size={16} aria-hidden />
            )}
            <span aria-live="polite">{result.isFetching ? '搜索中…' : '搜索'}</span>
          </button>
        </footer>
      </form>
    </Modal>
  );
}
export const QQExactLookup = withQQAccountScope(QQExactLookupBody);
