import type { inferRouterOutputs } from '@trpc/server';
import { ChevronLeft, ChevronRight, UsersRound, X } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import type { AppRouter } from '../../../shared/router';
import type { QQWriteBinding } from '../hooks/useQQWriteSession';
import { trpc } from '../trpc/client';
import { Modal } from './Dialog';
import { EmptyState } from './EmptyState';
import { LoadingSpinner, PanelLoading } from './LoadingIndicator';
import { QqAvatar } from './QqAvatar';
import '../styles/guild-members.css';

type MemberPage = inferRouterOutputs<AppRouter>['account']['guild']['memberPage'];

export function GuildMembersDialog({
  binding,
  guildId,
  guildName,
  channelId,
  channelName,
  enabled,
  onClose,
}: {
  binding: QQWriteBinding;
  guildId: string;
  guildName: string;
  channelId?: string | undefined;
  channelName?: string | undefined;
  enabled: boolean;
  onClose: () => void;
}) {
  const titleId = useId();
  const [pageIndex, setPageIndex] = useState(0);
  const query = trpc.account.guild.memberPage.useInfiniteQuery(
    { ...binding, guild: guildId, channelId },
    {
      enabled,
      retry: false,
      staleTime: Infinity,
      cacheTime: 0,
      trpc: { abortOnUnmount: true },
      getNextPageParam: (page) => page.next ?? undefined,
    },
  );
  const pages = useMemo(() => {
    // 服务端可能在后续页重复返回已列出的成员。
    const seen = new Set<string>();
    return query.data?.pages.map((page) =>
      page.items.filter(({ tinyId }) => {
        if (seen.has(tinyId)) return false;
        seen.add(tinyId);
        return true;
      }),
    );
  }, [query.data]);
  const members = pages?.[pageIndex];
  const hasCachedNext = Boolean(pages?.[pageIndex + 1]);
  const next = query.data?.pages[pageIndex]?.next;
  const repeatedCursor =
    !hasCachedNext &&
    !!next &&
    query.data?.pages.some(
      (page, index) =>
        index < pageIndex &&
        page.next?.index === next.index &&
        page.next?.transBuf === next.transBuf,
    );

  async function goNext() {
    if (hasCachedNext) {
      setPageIndex(pageIndex + 1);
    } else if (enabled && next && !repeatedCursor && !query.isFetching) {
      const result = await query.fetchNextPage({ cancelRefetch: false });
      if (result.data?.pages[pageIndex + 1]) setPageIndex(pageIndex + 1);
    }
  }

  return (
    <Modal
      width={480}
      labelledBy={titleId}
      onClose={onClose}
      className="weq-guild-members-modal"
      focusContainerOnOpen
    >
      <header className="weq-guild-members-header">
        <span className="weq-guild-members-icon" aria-hidden>
          <UsersRound size={19} />
        </span>
        <div className="weq-guild-members-heading">
          <h2 id={titleId}>频道成员</h2>
          <p>{channelName ? `${guildName} / ${channelName}` : guildName}</p>
        </div>
        <button
          type="button"
          className="weq-set-btn weq-guild-members-close"
          aria-label="关闭成员列表"
          onClick={onClose}
        >
          <X size={17} aria-hidden />
        </button>
      </header>
      <div className="weq-guild-members-body" key={pageIndex}>
        {members?.length ? (
          <ul className="weq-guild-members-list" aria-label="当前页成员">
            {members.map((member) => (
              <MemberRow key={member.tinyId} member={member} />
            ))}
          </ul>
        ) : query.isInitialLoading ? (
          <PanelLoading>正在加载成员…</PanelLoading>
        ) : query.isError && !members ? (
          <EmptyState
            title="成员加载失败"
            body={query.error.message}
            action={
              <button
                type="button"
                className="weq-set-btn"
                disabled={!enabled || query.isFetching}
                onClick={() => void query.refetch()}
              >
                重试
              </button>
            }
            role="status"
          />
        ) : (
          <EmptyState
            title={members ? '此页暂无成员' : '频道暂不可用'}
            icon={<UsersRound />}
            role="status"
          />
        )}
      </div>
      {members && (
        <footer className="weq-guild-members-footer">
          {repeatedCursor ? (
            <p role="status">QQ 返回了重复的分页游标。</p>
          ) : query.isError && !hasCachedNext ? (
            <p role="status">下一页加载失败，点击「下一页」重试。</p>
          ) : null}
          <button
            type="button"
            className="weq-set-btn"
            disabled={pageIndex === 0 || query.isFetchingNextPage}
            onClick={() => setPageIndex(pageIndex - 1)}
          >
            <ChevronLeft size={15} aria-hidden /> 上一页
          </button>
          <span role="status" className="weq-guild-members-page">
            第 {pageIndex + 1} 页
          </span>
          <button
            type="button"
            className="weq-set-btn"
            disabled={!hasCachedNext && (!enabled || !next || !!repeatedCursor || query.isFetching)}
            onClick={() => void goNext()}
          >
            下一页{' '}
            {query.isFetchingNextPage ? <LoadingSpinner /> : <ChevronRight size={15} aria-hidden />}
          </button>
        </footer>
      )}
    </Modal>
  );
}

function MemberRow({ member }: { member: MemberPage['items'][number] }) {
  const name = member.name || '未命名成员';
  return (
    <li className="weq-guild-member">
      <QqAvatar url={member.avatarUrl} size={34} className="weq-guild-member-avatar" />
      <span className="weq-guild-member-name" title={name}>
        {name}
      </span>
      <span
        className="weq-guild-member-identity"
        data-kind={member.identity.kind}
        title={member.identity.name}
      >
        {member.identity.name}
      </span>
    </li>
  );
}
