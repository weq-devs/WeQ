import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { formatDate } from '@weq/time';
import type { ProfilePerson } from '../../hooks/useContactCard';
import { GroupHistoryNavigationContext, GroupSpeechPreviewContext } from '../../lib/chatNavigation';
import { PROFILE_QUERY_OPTIONS } from '../../lib/profileQuery';
import { type QQWriteBinding, useQQWriteSession } from '../../hooks/useQQWriteSession';
import { client } from '../../trpc/client';
import { LoadingIndicator } from '../LoadingIndicator';
import { useTabActive } from '../RetainedTabs.shared';
import { ContactEmptyState, ContactInlineError, ContactSection } from './ContactRow';
import { ProfileDisclosure } from './ProfileDisclosure';
import '../../styles/contact-workspace.css';

type HistoryRow = Awaited<ReturnType<typeof client.account.groupSenderNames.query>>['rows'][number];
type HistorySelection = { groupCode?: string; name: string };
type HistoryInput = {
  binding: QQWriteBinding | null | undefined;
  uid: string;
  groupCode?: string;
  name?: string;
};

export function GroupSenderNameHistory({
  person,
  groupCode,
}: {
  person: ProfilePerson;
  groupCode?: string;
}) {
  const [loading, setLoading] = useState(false);
  const uid = person.uid || person.id;
  if (person.clone || !/^u_[\w-]+$/.test(uid)) return null;
  return (
    <ProfileDisclosure key={groupCode ?? 'all'} title="历史称呼" loading={loading}>
      <History person={person} uid={uid} groupCode={groupCode} onLoadingChange={setLoading} />
    </ProfileDisclosure>
  );
}

function useHistoryResults({ binding, uid, groupCode, name }: HistoryInput) {
  const active = useTabActive();
  const enabled = active && Boolean(binding);
  const result = useInfiniteQuery({
    ...PROFILE_QUERY_OPTIONS,
    refetchOnMount: true,
    queryKey: ['profile-sender-name-history', binding, uid, groupCode, name],
    enabled,
    queryFn: ({ pageParam = 0, signal }) =>
      client.account.groupSenderNames.query(
        {
          ...binding!,
          groupCode,
          senderUid: uid,
          profileHistory: true,
          summary: name === undefined,
          historyName: name,
          offset: pageParam,
        },
        { signal },
      ),
    getNextPageParam: (last) => last.nextOffset,
  });
  const first = result.data?.pages[0];
  const status = useQuery({
    ...PROFILE_QUERY_OPTIONS,
    queryKey: ['profile-sender-name-progress', binding, uid, groupCode],
    enabled: enabled && first?.revision !== undefined && !result.isError,
    queryFn: ({ signal }) =>
      client.account.groupSenderNames.query(
        {
          ...binding!,
          groupCode,
          senderUid: uid,
          profileHistory: true,
          statusOnly: true,
        },
        { signal },
      ),
    refetchInterval: (data, query) =>
      enabled && query.state.status !== 'error' ? (data?.indexPending ? 750 : 3000) : false,
    refetchOnMount: 'always',
  });
  const { refetch } = result;
  const hasUpdate =
    first?.revision !== undefined &&
    status.data?.revision !== undefined &&
    status.dataUpdatedAt >= result.dataUpdatedAt &&
    first.revision !== status.data.revision;
  const canUpdate = enabled && !result.isFetching && !result.isError;
  useEffect(() => {
    if (hasUpdate && canUpdate) void refetch({ cancelRefetch: false });
  }, [hasUpdate, canUpdate, refetch]);
  return { result, progressFailed: status.isError, retryProgress: status.refetch };
}

function HistoryPageEnd({
  result,
  progressFailed,
  retryProgress,
}: ReturnType<typeof useHistoryResults>) {
  const active = useTabActive();
  const end = useRef<HTMLDivElement>(null);
  const nextOffset = result.data?.pages.at(-1)?.nextOffset;
  const fetchNextPage = result.fetchNextPage;
  const observeEnd = active && !result.isFetching && !result.isError;
  useEffect(() => {
    const node = end.current;
    const Observer = node?.ownerDocument.defaultView?.IntersectionObserver;
    if (!observeEnd || nextOffset === undefined || !node || !Observer) return;
    const observer = new Observer(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        void fetchNextPage({ cancelRefetch: false });
      },
      { rootMargin: '0px 0px 160px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [observeEnd, nextOffset, fetchNextPage]);
  return (
    <>
      {result.isError ? (
        <ContactInlineError
          message="历史称呼读取失败"
          retrying={result.isFetching}
          onRetry={() => void result.refetch()}
        />
      ) : null}
      {!result.isError && progressFailed ? (
        <ContactInlineError message="历史称呼更新失败" onRetry={() => void retryProgress()} />
      ) : null}
      {result.isFetchingNextPage ? (
        <div role="status">
          <LoadingIndicator />
        </div>
      ) : null}
      {observeEnd && nextOffset !== undefined ? <div ref={end} aria-hidden /> : null}
    </>
  );
}

function History({
  person,
  uid,
  groupCode,
  onLoadingChange,
}: {
  person: ProfilePerson;
  uid: string;
  groupCode?: string;
  onLoadingChange: (loading: boolean) => void;
}) {
  const { binding } = useQQWriteSession(`sender-name-history:${uid}`, true);
  const speech = useContext(GroupSpeechPreviewContext);
  const active = useTabActive();
  const [selected, setSelected] = useState<HistorySelection>();
  const [speechTrigger, setSpeechTrigger] = useState<{ code: string; element: HTMLElement }>();
  const history = useHistoryResults({ binding, uid, groupCode });
  const { result, progressFailed } = history;
  const pending = result.data?.pages[0]?.indexPending === true;
  const loading = result.isInitialLoading || (pending && !progressFailed);
  useLayoutEffect(() => onLoadingChange(loading), [loading, onLoadingChange]);
  const rows = result.data?.pages.flatMap((page) => page.rows) ?? [];
  const nicknames: HistoryRow[] = [];
  const groups = new Map<string, { name: string; rows: HistoryRow[] }>();
  const displayed = new Set<string>();
  for (const row of rows) {
    const key = `${row.groupCode ?? ''}:${row.name}`;
    if (displayed.has(key)) continue;
    displayed.add(key);
    if (row.kind === 'nickname') {
      nicknames.push(row);
    } else if (row.groupCode) {
      const group = groups.get(row.groupCode);
      if (group) group.rows.push(row);
      else groups.set(row.groupCode, { name: row.groupName || row.groupCode, rows: [row] });
    }
  }
  const closeSpeech = speech?.close;
  const preview = speech?.anchored;
  const previewCode = preview && speechTrigger?.element === preview.anchor && speechTrigger.code;
  const previewAnchor = previewCode && groups.has(previewCode) ? preview?.anchor : undefined;
  useLayoutEffect(() => {
    if (!active || !previewAnchor || !closeSpeech) return;
    return () => closeSpeech(previewAnchor);
  }, [active, previewAnchor, closeSpeech]);
  function names(items: HistoryRow[], currentName?: string) {
    return (
      <ul className="weq-profile-message-names" role="list">
        {items.map((row, index) => {
          const code = row.groupCode ?? undefined;
          const open = selected?.name === row.name && selected?.groupCode === code;
          return (
            <li key={row.name} className="weq-profile-message-name" data-privacy-sensitive>
              <span className="weq-profile-message-name-value">{row.name}</span>
              <div className="weq-profile-message-name-dates">
                {index === 0 && row.name === currentName ? <span>当前</span> : null}
                <HistoryDates row={row} summary />
                <button
                  type="button"
                  className="weq-profile-section-action"
                  aria-expanded={open}
                  onClick={() =>
                    setSelected(open ? undefined : { name: row.name, groupCode: code })
                  }
                >
                  {open ? '收起使用时段' : '查看使用时段'}
                </button>
              </div>
              {open ? (
                <NamePeriods binding={binding} uid={uid} groupCode={code} name={row.name} />
              ) : null}
            </li>
          );
        })}
      </ul>
    );
  }
  return (
    <>
      {!binding ? <ContactEmptyState>暂时无法读取历史称呼</ContactEmptyState> : null}
      {result.isSuccess && !pending && !rows.length ? (
        <ContactEmptyState>没有找到保存的称呼</ContactEmptyState>
      ) : null}
      {nicknames.length > 0 ? (
        <ContactSection title="QQ 昵称">{names(nicknames, person.nick?.trim())}</ContactSection>
      ) : null}
      {[...groups].map(([code, { name, rows: groupRows }]) =>
        groupCode ? (
          <div key={code}>{names(groupRows)}</div>
        ) : (
          <ContactSection
            key={code}
            title={name}
            action={
              speech ? (
                <button
                  type="button"
                  className="weq-profile-section-action"
                  aria-haspopup="dialog"
                  aria-expanded={active && previewCode === code}
                  onClick={(event) => {
                    const element = event.currentTarget;
                    if (previewCode === code) {
                      speech.close(element);
                      return;
                    }
                    setSpeechTrigger({ code, element });
                    speech.open(
                      { ...person, profileContext: { groupCode: code, groupName: name } },
                      'contact',
                      element,
                    );
                  }}
                >
                  查看本群发言
                </button>
              ) : undefined
            }
          >
            {names(groupRows)}
          </ContactSection>
        ),
      )}
      {active && previewAnchor ? preview?.content : null}
      <HistoryPageEnd {...history} />
    </>
  );
}

function NamePeriods(input: HistoryInput) {
  const history = useHistoryResults(input);
  const { result, progressFailed } = history;
  const rows = new Map<string, HistoryRow>();
  for (const page of result.data?.pages ?? [])
    for (const row of page.rows) rows.set(`${row.first.groupCode}:${row.first.msgId}`, row);
  const pending =
    result.isInitialLoading || (result.data?.pages[0]?.indexPending === true && !progressFailed);
  return (
    <div className="weq-profile-message-name-periods" aria-busy={pending || undefined}>
      {rows.size ? (
        <ul className="weq-profile-message-names" aria-label="使用时段" role="list">
          {[...rows].map(([key, row]) => (
            <li key={key} className="weq-profile-message-name">
              <HistoryDates row={row} />
            </li>
          ))}
        </ul>
      ) : pending ? (
        <LoadingIndicator />
      ) : result.isSuccess ? (
        <ContactEmptyState>没有找到使用时段</ContactEmptyState>
      ) : null}
      <HistoryPageEnd {...history} />
    </div>
  );
}

function HistoryDates({
  row: { first, last },
  summary = false,
}: {
  row: HistoryRow;
  summary?: boolean;
}) {
  const same = first.msgId === last.msgId && first.groupCode === last.groupCode;
  return (
    <span className="weq-profile-message-name-range">
      <HistoryDate
        point={first}
        label="首条消息"
        caption={summary ? (same ? '首次与末次出现' : '首次出现') : undefined}
      />
      {same ? null : (
        <>
          {summary ? null : <span aria-hidden>~</span>}
          <HistoryDate point={last} label="末条消息" caption={summary ? '末次出现' : undefined} />
        </>
      )}
    </span>
  );
}

function HistoryDate({
  point,
  label,
  caption,
}: {
  point: HistoryRow['first'];
  label: string;
  caption?: string;
}) {
  const jump = useContext(GroupHistoryNavigationContext);
  const instant = new Date(point.sendTime * 1000);
  if (!Number.isFinite(instant.getTime())) return null;
  const display = formatDate(instant);
  const date = (
    <>
      {caption ? <span>{caption} </span> : null}
      <time className="weq-number weq-number-inherit" dateTime={instant.toISOString()}>
        {display}
      </time>
    </>
  );
  const code = point.groupCode;
  return jump && code ? (
    <button
      type="button"
      className="weq-profile-section-action"
      aria-label={`定位到 ${display} 的${label}`}
      onClick={() => jump({ code, name: point.groupName || code }, point)}
    >
      {date}
    </button>
  ) : (
    date
  );
}
