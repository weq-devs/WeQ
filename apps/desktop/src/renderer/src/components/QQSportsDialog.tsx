import { useEffect, useRef, useState } from 'react';
import { AlertCircle, Check, Footprints, Minus, Plus, RefreshCw, Send } from 'lucide-react';
import { client, trpc } from '../trpc/client';
import { useQQWriteSession } from '../hooks/useQQWriteSession';
import { EditorDialog } from './EditorDialog';
import { NumericText } from './NumericText';
import { ContactRow } from './contactProfile/ContactRow';
import '../styles/qq-sports.css';
const milestones = Array.from({ length: 24 }, (_, i) => (i + 1) * 500);

function useSports(uin: string) {
  const session = useQQWriteSession(`qq-sports:${uin}`, true);
  const input = {
    expectedAccountUin: session.binding?.expectedAccountUin ?? '',
    expectedAccountConfigId: session.binding?.expectedAccountConfigId ?? '',
    uin,
  };
  const query = trpc.account.profileExtras.sports.useQuery(input, {
    enabled: session.available && /^[1-9]\d{0,19}$/.test(uin),
    staleTime: 30_000,
    cacheTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  return { session, query, input };
}

export function SportsProfileRow({ uin }: { uin: string }) {
  const { session, query } = useSports(uin);
  return (
    <ContactRow label="今日运动步数" icon={<Footprints size={13} />}>
      <span className="weq-sports-inline">
        {query.data ? (
          <NumericText>{`${query.data.steps.toLocaleString()} 步`}</NumericText>
        ) : (
          <span className="weq-sports-muted">
            {!session.available ? 'QQ 未连接' : query.isFetching ? '读取中…' : '暂未读到步数'}
          </span>
        )}
        {session.available ? (
          <button
            type="button"
            className="weq-sports-icon"
            aria-label="刷新今日步数"
            title={query.error?.message ?? '刷新今日步数'}
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            <RefreshCw size={12} />
          </button>
        ) : null}
      </span>
    </ContactRow>
  );
}

export function QQSportsDialog({ uin, onClose }: { uin: string; onClose: () => void }) {
  const { session, query, input } = useSports(uin);
  const [value, setValue] = useState('');
  const [feedback, setFeedback] = useState<{
    text: string;
    tone: 'accepted' | 'confirmed' | 'error';
  } | null>(null);
  const initialized = useRef(false);
  const mounted = useRef(true);
  const scope = `${input.expectedAccountUin}:${input.expectedAccountConfigId}:${uin}`;
  const latest = useRef(scope);
  latest.current = scope;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!initialized.current && query.data) {
      initialized.current = true;
      setValue(String(query.data.steps));
    }
  }, [query.data]);
  const steps = Number(value);
  const valid = /^\d+$/.test(value) && Number.isInteger(steps) && steps >= 0 && steps <= 0xffffffff;
  const canWrite = session.available && session.binding?.expectedAccountUin === uin;
  const changed = initialized.current && value !== String(query.data?.steps);
  function adjust(delta: number) {
    initialized.current = true;
    setValue(String(Math.max(0, Math.min(0xffffffff, (valid ? steps : 0) + delta))));
    setFeedback(null);
  }
  async function submit() {
    if (!valid || !canWrite) return;
    const submittedScope = scope;
    setFeedback(null);
    await session.run(
      async (binding) => {
        try {
          await client.account.profileExtras.reportSteps.mutate({ ...binding, steps });
        } catch (error) {
          if (mounted.current && latest.current === submittedScope)
            setFeedback({
              text: error instanceof Error ? error.message : String(error),
              tone: 'error',
            });
          throw error;
        }
        if (mounted.current && latest.current === submittedScope)
          setFeedback({ text: '上报已接收，等待 QQ 更新今日步数', tone: 'accepted' });
        const result = await query.refetch();
        if (mounted.current && latest.current === submittedScope) {
          const confirmed = !result.isError && result.data?.steps === steps;
          setFeedback({
            text: confirmed ? '今日步数已更新' : '上报已接收；QQ 尚未同步，可稍后刷新核对',
            tone: confirmed ? 'confirmed' : 'accepted',
          });
        }
        return { state: 'accepted' };
      },
      undefined,
      { feedback: 'failure-only', refreshCaches: false },
    );
  }
  return (
    <EditorDialog
      title="QQ 运动"
      width={440}
      onClose={onClose}
      busy={session.busy}
      draft={changed && (!feedback || feedback.tone === 'error') ? value : null}
      bodyClassName="weq-sports-body"
      className="weq-sports-dialog"
    >
      <form
        className="weq-sports"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <section className="weq-sports-today" aria-label="今日步数" data-privacy-sensitive>
          <div className="weq-sports-today-label">
            <Footprints size={19} aria-hidden />
            <span>今日已走</span>
            <button
              type="button"
              className="weq-sports-icon"
              aria-label="刷新今日步数"
              title="刷新今日步数"
              disabled={!session.available || query.isFetching || session.busy}
              onClick={() => void query.refetch()}
            >
              <RefreshCw size={15} />
            </button>
          </div>
          <div className="weq-sports-count">
            <NumericText>{query.data ? query.data.steps.toLocaleString() : '—'}</NumericText>
            <span>步</span>
          </div>
          <p className="weq-sports-wording">
            {!session.available
              ? '连接 QQ 后查看今日运动'
              : query.error
                ? query.error.message
                : query.isInitialLoading
                  ? '正在读取今日步数…'
                  : query.data?.wording || '每一步，都算数'}
          </p>
          <div className="weq-sports-track" aria-hidden>
            {milestones.map((milestone) => (
              <span
                key={milestone}
                className={milestone <= (query.data?.steps ?? 0) ? 'is-filled' : ''}
              />
            ))}
          </div>
        </section>
        <section className="weq-sports-entry">
          <label htmlFor="weq-sports-steps">上报今日步数</label>
          <div className="weq-sports-stepper">
            <button
              type="button"
              className="weq-sports-icon"
              aria-label="减少 1000 步"
              title="减少 1000 步"
              disabled={session.busy || (valid && steps === 0)}
              onClick={() => adjust(-1000)}
            >
              <Minus size={18} />
            </button>
            <div>
              <input
                id="weq-sports-steps"
                className="weq-number"
                type="text"
                inputMode="numeric"
                autoComplete="off"
                value={value}
                aria-invalid={value !== '' && !valid}
                aria-describedby="weq-sports-hint"
                maxLength={10}
                placeholder="0"
                onChange={(event) => {
                  initialized.current = true;
                  setValue(event.target.value);
                  setFeedback(null);
                }}
              />
              <span>步</span>
            </div>
            <button
              type="button"
              className="weq-sports-icon"
              aria-label="增加 1000 步"
              title="增加 1000 步"
              disabled={session.busy || (valid && steps === 0xffffffff)}
              onClick={() => adjust(1000)}
            >
              <Plus size={18} />
            </button>
          </div>
          <div className="weq-sports-presets">
            {[5000, 8000, 10000].map((preset) => (
              <button
                type="button"
                key={preset}
                aria-pressed={valid && steps === preset}
                onClick={() => {
                  initialized.current = true;
                  setValue(String(preset));
                  setFeedback(null);
                }}
              >
                <NumericText>{preset.toLocaleString()}</NumericText>
                <span>步</span>
              </button>
            ))}
          </div>
          <p id="weq-sports-hint" className="weq-sports-hint">
            {value !== '' && !valid
              ? '请输入 0 至 4,294,967,295 之间的整数'
              : '上报的是今日累计步数，最终以 QQ 同步结果为准。'}
          </p>
        </section>
        {feedback ? (
          <p
            className={`weq-sports-feedback is-${feedback.tone}`}
            role={feedback.tone === 'error' ? 'alert' : 'status'}
          >
            {feedback.tone === 'error' ? (
              <AlertCircle size={15} aria-hidden />
            ) : (
              <Check size={15} aria-hidden />
            )}
            {feedback.text}
          </p>
        ) : null}
        <button
          type="submit"
          className="weq-set-btn-primary weq-sports-submit"
          disabled={!canWrite || !valid || session.busy}
        >
          <Send size={15} aria-hidden />
          {session.busy ? '正在上报…' : '上报步数'}
        </button>
      </form>
    </EditorDialog>
  );
}
