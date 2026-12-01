import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { z } from 'zod/v3';
import { Loader2, MoreHorizontal, Plus, Send, Trash2, X } from 'lucide-react';
import { client, trpc } from '../../trpc/client';
import { useQQAutoRefresh } from '../../hooks/useQQAutoRefresh';
import { useGroupNoticePublishers } from '../../hooks/useGroupNoticePublishers';
import { localFileUrl } from '../../lib/resourceUrl';
import {
  mergeGroupNotices,
  type GroupBulletinWire,
  type GroupNoticeEntry,
} from '../../lib/groupNotices';
import { useDraftClose, useDraftProtection } from '../../lib/draftClose';
import { ConversationActionsMenu } from '../ConversationActionsMenu';
import { GroupBulletinList } from '../GroupBulletinList';
import { ActionFeedback, ActionIcon, ImageAction } from './shared';
import { useQQAction, useQQGroupPermissions, withQQAccountScope } from './shared.shared';
import '../../styles/group-content-management.css';
import { ContactEmptyState } from '../contactProfile/ContactRow';
import { PageSnapshotsFallback } from '../PageSnapshots';
import { usePageDraftConfirmation, usePageState } from '../PageSnapshots.shared';

const emptyDraft = {
  content: '',
  picture: null as { path: string; fileName: string } | null,
  pinned: false,
  required: false,
  newMembers: false,
  popup: false,
  editCardGuide: false,
};
const noticeDraftSchema = z.object({
  content: z.string(),
  picture: z.object({ path: z.string(), fileName: z.string() }).nullable(),
  pinned: z.boolean(),
  required: z.boolean(),
  newMembers: z.boolean(),
  popup: z.boolean(),
  editCardGuide: z.boolean(),
});
const NOTICE_PUBLISHED_EVENT = 'weq:group-notice-published';
type NoticePublishedReceipt = { key: string; draft: z.infer<typeof noticeDraftSchema> };
const emptyBulletins: GroupBulletinWire[] = [];
function GroupNoticeActionsBody({
  groupId,
  groupName = '',
  currentAnnouncement,
  bulletins = emptyBulletins,
  bulletinsStatus,
  initialNoticeId,
  preserveDraft = false,
}: {
  groupId: number;
  groupName?: string;
  currentAnnouncement?: string | null;
  bulletins?: GroupBulletinWire[];
  bulletinsStatus?: 'loading' | 'error';
  initialNoticeId?: string;
  preserveDraft?: boolean;
}) {
  const a = useQQAction(`notice:${groupId}`);
  const permissions = useQQGroupPermissions(groupId, a);
  const canManage = permissions.data?.canManage === true;
  const autoRefresh = useQQAutoRefresh(a.available && canManage);
  const draftKey = JSON.stringify([
    'group-notice',
    a.binding?.expectedAccountUin,
    a.binding?.expectedAccountConfigId,
    groupId,
  ]);
  const [draft, setDraft] = usePageState(
    draftKey,
    emptyDraft,
    noticeDraftSchema,
    true,
    preserveDraft,
  );
  const confirmDraft = usePageDraftConfirmation(draftKey, emptyDraft);
  const liveDraft = useRef(draft);
  liveDraft.current = draft;
  const [editor, setEditor] = useState(
    () => preserveDraft && !initialNoticeId && JSON.stringify(draft) !== JSON.stringify(emptyDraft),
  );
  const revision = useRef(0);
  const mounted = useRef(true);
  const newButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [sending, setSending] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; entry: GroupNoticeEntry } | null>(null);
  const busy = a.busy || a.pending;
  useEffect(() => {
    if (!preserveDraft) return;
    const published = (event: Event) => {
      const receipt = (event as CustomEvent<NoticePublishedReceipt>).detail;
      if (
        receipt?.key !== draftKey ||
        JSON.stringify(liveDraft.current) !== JSON.stringify(receipt.draft)
      )
        return;
      confirmDraft(receipt.draft);
      revision.current++;
      setDraft(emptyDraft);
      restoreFocus.current = true;
      setEditor(false);
    };
    window.addEventListener(NOTICE_PUBLISHED_EVENT, published);
    return () => window.removeEventListener(NOTICE_PUBLISHED_EVENT, published);
  }, [preserveDraft, draftKey, confirmDraft, setDraft]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (editor) textarea.current?.focus();
  }, [editor]);
  useEffect(() => {
    if (!editor && !busy && restoreFocus.current) {
      newButton.current?.focus();
      restoreFocus.current = false;
    }
  }, [editor, busy]);
  function resetEditor() {
    revision.current++;
    setDraft(emptyDraft);
    restoreFocus.current = true;
    setEditor(false);
  }
  const registered = useDraftProtection(preserveDraft ? null : draft, !preserveDraft && busy);
  const closing = useDraftClose(
    () => {
      registered.reset(preserveDraft ? null : emptyDraft);
      closing.reset(preserveDraft ? null : emptyDraft);
      resetEditor();
    },
    preserveDraft ? null : draft,
    !preserveDraft && busy,
  );
  const notices = trpc.account.qqActions.notices.useQuery({ ...a.binding!, groupId }, autoRefresh);
  const onlineNotices = canManage ? notices.data : undefined;
  const loadingHistory = bulletinsStatus === 'loading';
  const loadingOnline =
    (permissions.isFetching && !permissions.data) ||
    (canManage && notices.isFetching && !notices.data);
  const needsTarget = Boolean(
    initialNoticeId &&
      !bulletins.some((item) => item.fid === initialNoticeId) &&
      !onlineNotices?.some((item) => item.noticeId === initialNoticeId),
  );
  const lookup =
    needsTarget && !loadingHistory && a.binding && initialNoticeId
      ? {
          ...a.binding,
          kind: 'groupBulletin' as const,
          groupCode: String(groupId),
          id: initialNoticeId,
        }
      : null;
  const target = useQuery({
    queryKey: ['group-notice-target', lookup],
    queryFn: () => (lookup ? client.account.searchTargets.group.query(lookup) : null),
    enabled: Boolean(lookup),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const located =
    needsTarget && target.data?.kind === 'bulletin' ? target.data.bulletin : undefined;
  const targetUnavailable = needsTarget && !located && target.isError && !loadingOnline;
  const mergedEntries = useMemo(
    () => mergeGroupNotices(located ? [...bulletins, located] : bulletins, onlineNotices),
    [bulletins, located, onlineNotices],
  );
  const entries = useGroupNoticePublishers(String(groupId), mergedEntries);
  const hasContent = entries.length > 0 || Boolean(currentAnnouncement?.trim());
  const historyFailed = bulletinsStatus === 'error';
  const onlineError = canManage ? notices.error : null;
  async function refresh() {
    const result = await notices.refetch();
    if (result.error) throw result.error;
  }
  function change(patch: Partial<typeof draft>) {
    revision.current++;
    setDraft((value) => ({ ...value, ...patch }));
  }
  async function publish() {
    if (sending || a.disabled || !canManage || !draft.content.trim()) return;
    const capturedRevision = revision.current;
    const selected = { ...draft };
    const before = new Set(notices.data?.map((notice) => notice.noticeId));
    let accepted = false;
    setSending(true);
    try {
      await a.perform(
        async (binding) => {
          const result = await client.account.qqActions.notice.mutate({
            ...binding,
            groupId,
            action: 'publish',
            content: selected.content,
            imagePath: selected.picture?.path,
            pinned: selected.pinned,
            popup: selected.popup,
            editCardGuide: selected.editCardGuide,
            confirmRequired: selected.required,
            newMembers: selected.newMembers,
          });
          accepted = result.state === 'accepted' || result.state === 'confirmed';
          if (accepted && preserveDraft) {
            confirmDraft(selected);
            window.dispatchEvent(
              new CustomEvent<NoticePublishedReceipt>(NOTICE_PUBLISHED_EVENT, {
                detail: { key: draftKey, draft: selected },
              }),
            );
          }
          return result;
        },
        async () => {
          if (accepted && mounted.current && capturedRevision === revision.current) {
            registered.reset(preserveDraft ? null : emptyDraft);
            closing.reset(preserveDraft ? null : emptyDraft);
            resetEditor();
          }
          await refresh();
        },
        `向 QQ 群 ${groupId} 发布公告？`,
        {
          readback: async () => {
            const result = await notices.refetch();
            if (result.error) throw result.error;
            return (
              result.data?.some(
                (notice) => !before.has(notice.noticeId) && notice.text.includes(selected.content),
              ) ?? false
            );
          },
        },
      );
    } finally {
      if (mounted.current) setSending(false);
    }
  }
  const options = [
    ['popup', '弹窗提醒'],
    ['editCardGuide', '群昵称引导'],
    ['pinned', '置顶'],
    ['required', '需要确认'],
    ['newMembers', '新成员公告'],
  ] as const;
  return (
    <section className="weq-notice-management" aria-label="群公告内容">
      <div className="weq-content-toolbar">
        {entries.length ? (
          <span>
            <span className="weq-number weq-number-inherit">{entries.length}</span> 条历史公告
          </span>
        ) : null}
        {canManage && (
          <div>
            <button
              ref={newButton}
              type="button"
              className="weq-set-iconbtn"
              title="新建公告"
              aria-label="新建公告"
              aria-expanded={editor}
              disabled={a.disabled || editor}
              onClick={() => setEditor(true)}
            >
              <Plus size={17} />
            </button>
          </div>
        )}
      </div>
      {needsTarget && !located ? (
        targetUnavailable ? (
          <p role="alert" className="weq-content-error">
            这条公告已移除或暂时无法读取。
          </p>
        ) : (
          <p role="status" className="weq-content-status">
            正在查找这条公告…
          </p>
        )
      ) : !hasContent && (loadingHistory || loadingOnline) ? (
        <p role="status" className="weq-content-status">
          正在读取公告…
        </p>
      ) : null}
      {historyFailed && (
        <p role="alert" className="weq-content-error">
          历史公告读取失败
        </p>
      )}
      {onlineError && (
        <p role="alert" className="weq-content-error">
          {onlineError.message}
        </p>
      )}
      {permissions.error && (
        <p role="status" className="weq-content-status">
          管理权限未确认：{permissions.error.message}
        </p>
      )}
      {canManage && !a.available && (
        <p role="status" className="weq-content-status">
          QQ 在线能力未就绪，本地公告仍可阅读
        </p>
      )}
      {editor && (
        <section
          className="weq-notice-editor weq-qq-action-form"
          aria-label="公告发布编辑器"
          aria-busy={sending}
        >
          <div className="weq-content-toolbar">
            <h3>发布新公告</h3>
            <ActionIcon
              label="关闭公告编辑器"
              disabled={busy}
              onClick={
                preserveDraft
                  ? () => {
                      restoreFocus.current = true;
                      setEditor(false);
                    }
                  : closing.requestClose
              }
            >
              <X size={16} />
            </ActionIcon>
          </div>
          <textarea
            ref={textarea}
            aria-label="新公告内容"
            placeholder="公告内容"
            value={draft.content}
            maxLength={4096}
            onChange={(event) => change({ content: event.target.value })}
          />
          <div className="weq-qq-action-options">
            {options.map(([key, label]) => (
              <label key={key}>
                <input
                  type="checkbox"
                  checked={draft[key]}
                  onChange={(event) => change({ [key]: event.target.checked })}
                />
                {label}
              </label>
            ))}
          </div>
          {draft.picture && (
            <div className="weq-qq-action-image">
              <img src={localFileUrl(draft.picture.path)} alt={draft.picture.fileName} />
              <ActionIcon
                label="移除公告图片"
                disabled={busy}
                onClick={() => change({ picture: null })}
              >
                <Trash2 size={15} />
              </ActionIcon>
            </div>
          )}
          <div className="weq-qq-action-bar">
            <ImageAction
              disabled={a.disabled || !canManage}
              onClick={() =>
                void a.pickImage().then((picture) => {
                  if (picture) change({ picture });
                })
              }
            />
            <ActionIcon
              label="发布公告"
              disabled={a.disabled || !canManage || !draft.content.trim()}
              onClick={() => void publish()}
            >
              {sending ? <Loader2 size={16} className="weq-spin" /> : <Send size={16} />}
            </ActionIcon>
          </div>
        </section>
      )}
      <ActionFeedback action={a} />
      {currentAnnouncement?.trim() && (
        <section className="weq-current-notice">
          <h3>当前公告</h3>
          <p>{currentAnnouncement}</p>
        </section>
      )}
      <GroupBulletinList
        initialNoticeId={initialNoticeId}
        entries={entries}
        groupCode={String(groupId)}
        groupName={groupName}
        tools={(entry) =>
          canManage && entry.noticeId ? (
            <button
              type="button"
              className="weq-set-iconbtn weq-notice-row-menu"
              title="公告操作"
              aria-label={`公告操作 ${entry.noticeId}`}
              disabled={a.disabled}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setMenu({ x: rect.left, y: rect.bottom, entry });
              }}
            >
              <MoreHorizontal size={17} />
            </button>
          ) : null
        }
        onContextMenu={(event, entry) => {
          if (!canManage || !entry.noticeId || a.disabled) return;
          event.preventDefault();
          setMenu({ x: event.clientX, y: event.clientY, entry });
        }}
      />
      {!initialNoticeId &&
        !hasContent &&
        !loadingHistory &&
        !loadingOnline &&
        !historyFailed &&
        !onlineError && (
          <ContactEmptyState>
            还没有可显示的群公告。有权限的成员发布后会出现在这里。
          </ContactEmptyState>
        )}
      {menu && canManage && (
        <ConversationActionsMenu
          x={menu.x}
          y={menu.y}
          label="公告操作"
          onClose={() => setMenu(null)}
          actions={[
            {
              danger: 'outline',
              label: '删除公告',
              icon: <Trash2 size={15} />,
              disabled: a.disabled || !menu.entry.noticeId,
              action: () => {
                const selected = menu.entry;
                void a.perform(
                  (binding) =>
                    client.account.qqActions.notice.mutate({
                      ...binding,
                      groupId,
                      action: 'delete',
                      noticeId: selected.noticeId,
                    }),
                  refresh,
                  `删除公告「${selected.text.slice(0, 40)}」？不能撤销。`,
                  {
                    danger: 'outline',
                    readback: async () => {
                      const result = await notices.refetch();
                      if (result.error) throw result.error;
                      return Boolean(
                        result.data &&
                          !result.data.some((notice) => notice.noticeId === selected.noticeId),
                      );
                    },
                  },
                );
              },
            },
          ]}
        />
      )}
    </section>
  );
}
const ScopedGroupNoticeActions = withQQAccountScope(GroupNoticeActionsBody, (props) => ({
  kind: 'group',
  id: String(props.groupId),
  section: 'announcements',
}));
export function GroupNoticeActions(props: Parameters<typeof GroupNoticeActionsBody>[0]) {
  return (
    <PageSnapshotsFallback scope="qq-group-notices">
      <ScopedGroupNoticeActions key={props.groupId} {...props} />
    </PageSnapshotsFallback>
  );
}
