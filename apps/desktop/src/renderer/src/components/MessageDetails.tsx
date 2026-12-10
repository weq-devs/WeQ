import { lazy, Suspense, useMemo, useState, type ComponentProps } from 'react';
import { Braces, Copy, Database, FileJson, ListTree, Pencil, X } from 'lucide-react';
import { formatDateTime } from '@weq/time';
import { client, trpc } from '../trpc/client';
import type { Message, Conversation, User } from '../im-template/template/types';
import type { MessageDetailsSelection } from '../im-template/template/messageContextMenu';
import { messageCardElements } from '../im-template/template/messageContextMenu.shared';
import { copyTextToClipboard } from '../im-template/template/clipboard';
import { renderDefaultMessageContent } from '../im-template/template/messageRenderers';
import { resolveMessageSender } from '../im-template/template/conversationDisplay';
import { Avatar } from '../im-template/template/primitives';
import { messageContentText } from '../lib/messageClipboard';
import { messageCardJson } from '../lib/messageCardJson';
import { useRenderDocument } from '../lib/renderDocument';
import type { ForwardRecordWire } from '../state/forwardWindow';
import { BlobHexModal } from '../views/cache/BlobHexModal';
import { MessageDecorationCard } from './MessageDecorationCard';
import { MsgElementEditor } from './MsgElementEditor';
import { NumericText } from './NumericText';
import { QqMessageContent } from './QqMessageContent';
import { SegmentedControl } from './SegmentedControl';
import { EmptyState } from './EmptyState';
import { WindowSurface } from './WindowSurface';
import { useToastApi } from './Toast.shared';
import {
  isMessageRecordIdentifier,
  messageRecordField,
  messageSnapshotField,
  snapshotRecordFields,
  type MessageRecordFields,
} from './MessageDetails.shared';
import '../styles/message-details.css';

type Target = Parameters<typeof client.account.messageRecordDetails.query>[0];
type Elements = NonNullable<Message['qqElements']>;
type RecordResult = Awaited<ReturnType<typeof client.account.messageRecordDetails.query>>;
type LocalRecordElements = Extract<RecordResult, { kind: 'local' }>['elements'];
export type MessageRecordEdited = (id: string, elements: Elements) => void;

const LocalMessageEditor = lazy(() => import('./LocalMessageEditor'));

const tabs = [
  { value: 'body', label: '正文' },
  { value: 'dress', label: '装扮' },
  { value: 'metadata', label: '元数据' },
  { value: 'structure', label: '结构化数据' },
] as const;
type Tab = (typeof tabs)[number]['value'];
const sections = [
  ['elements', '消息元素', ListTree],
  ['card', '卡片载荷', Braces],
  ['cache', '引用与转发快照', FileJson],
  ['row', '原始记录', Database],
] as const;
type Section = (typeof sections)[number][0];
const maxJsonPreview = 64_000;

const emptyTarget: Target = {
  kind: 'c2c',
  conv: '',
  msgId: '0',
  expectedAccountUin: '',
  expectedAccountConfigId: '',
};

function encodeJson(value: unknown) {
  return JSON.stringify(
    value,
    (_key, item) => {
      if (typeof item === 'bigint') return item.toString();
      if (item?.type === 'Buffer' && Array.isArray(item.data))
        return item.data.map((byte: number) => byte.toString(16).padStart(2, '0')).join('');
      return item;
    },
    2,
  );
}

function isNumericValue(value: string | number) {
  return typeof value === 'number' || /^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value);
}

function RecordValue({ value, numberFont }: { value: string | number; numberFont: boolean }) {
  return numberFont ? <span className="weq-number weq-number-inherit">{value}</span> : value;
}

function Metadata({ record, snapshot }: { record: MessageRecordFields; snapshot?: boolean }) {
  const describe = snapshot ? messageSnapshotField : messageRecordField;
  const [blob, setBlob] = useState<{ hex: string; columnName: string }>();
  return (
    <>
      <table className="weq-message-detail-table">
        <thead>
          <tr>
            <th>字段</th>
            <th>可读值</th>
            <th>原始值</th>
          </tr>
        </thead>
        <tbody>
          {Object.entries(record.columns).map(([field, value]) => {
            const { name, display } = describe(field, value, record);
            const isScalar = typeof value === 'string' || typeof value === 'number';
            const isNickname = snapshot === true && field === 'sendNick';
            const numberFont =
              isScalar &&
              value !== '' &&
              !isNickname &&
              (isMessageRecordIdentifier(field) || isNumericValue(value));
            const directDisplay = isScalar && display === String(value);
            return (
              <tr key={field}>
                <th scope="row">
                  {name ? <span>{name}</span> : null}
                  <span className={name ? 'weq-message-detail-field-id' : undefined}>
                    <RecordValue value={field} numberFont={isNumericValue(field)} />
                  </span>
                </th>
                <td>
                  {display === undefined ? (
                    '—'
                  ) : directDisplay ? (
                    <RecordValue value={display} numberFont={numberFont} />
                  ) : (
                    <NumericText>{display}</NumericText>
                  )}
                </td>
                <td>
                  {value === null ? (
                    'NULL'
                  ) : typeof value === 'object' ? (
                    <button
                      type="button"
                      className="weq-message-detail-blob"
                      aria-haspopup="dialog"
                      onClick={() => setBlob({ hex: value.data, columnName: name ?? field })}
                    >
                      <NumericText>{value.bytes.toLocaleString('zh-CN')}</NumericText> 字节 · 查看
                      Hex
                    </button>
                  ) : (
                    <RecordValue value={value === '' ? '""' : value} numberFont={numberFont} />
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {blob ? <BlobHexModal {...blob} editable={false} onClose={() => setBlob(undefined)} /> : null}
    </>
  );
}

export function MessageDetails({
  selection,
  conversation,
  user,
  target,
  snapshot,
  forwardRecord,
  onEdited,
  isSender = false,
  onClose,
}: {
  selection: MessageDetailsSelection;
  conversation?: Conversation;
  user?: User;
  target?: Target;
  snapshot?: ForwardRecordWire;
  forwardRecord?: ComponentProps<typeof QqMessageContent>['forwardRecord'];
  onEdited?: MessageRecordEdited;
  isSender?: boolean;
  onClose: () => void;
}) {
  const { message, cardElements } = selection;
  const sender =
    message.sender ??
    (conversation && user ? resolveMessageSender(message, conversation, user) : undefined);
  const senderName = message.sender?.displayName || snapshot?.sendNick || sender?.displayName;
  const [tab, setTab] = useState<Tab>('body');
  const [selectedSection, setSection] = useState<Section>('elements');
  const [editing, setEditing] = useState(false);
  const [visualRecord, setVisualRecord] = useState<{
    elements: LocalRecordElements;
    revision: string;
  }>();
  const [openingEditor, setOpeningEditor] = useState(false);
  const [saving, setSaving] = useState(false);
  const [updated, setUpdated] = useState<Elements>();
  const document = useRenderDocument();
  const toast = useToastApi();
  const query = trpc.account.messageRecordDetails.useQuery(target ?? emptyTarget, {
    enabled: Boolean(target) && (tab === 'metadata' || tab === 'structure'),
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 30_000,
  });
  const record = query.data;
  const localRecord = record?.kind === 'local' ? record : undefined;
  const revision = localRecord?.revision;
  const editTarget = target?.kind === 'aiAssistant' ? undefined : target;
  const sourceSnapshot = snapshot ?? (record?.kind === 'cache' ? record.snapshot : undefined);
  const elements = updated ?? message.qqElements ?? [];
  const displayMessage = useMemo(
    () =>
      updated ? { ...message, body: messageContentText(updated), qqElements: updated } : message,
    [message, updated],
  );
  const cards = useMemo(() => {
    if (!updated) return cardElements;
    const selected = cardElements.flatMap((card) => {
      const id = card.data?.elementId;
      const match =
        id && updated.find((item) => item.type === card.type && item.data?.elementId === id);
      return match ? [match] : [];
    });
    return selected.length ? selected : messageCardElements({ message: displayMessage });
  }, [updated, displayMessage, cardElements]);
  const section = selectedSection === 'card' && !cards.length ? 'elements' : selectedSection;
  const canEdit = Boolean(editTarget && onEdited && revision);
  const canOpenEditor = Boolean(
    editTarget && !editTarget.cache && onEdited && user && (record === undefined || revision),
  );
  const formatted = useMemo(() => {
    if (tab !== 'structure') return '';
    switch (section) {
      case 'elements':
        return encodeJson(record?.elements ?? elements);
      case 'card':
        return cards.length ? messageCardJson(cards) : '';
      case 'cache':
        return encodeJson(snapshot?.subMsgs ?? localRecord?.cache ?? []);
      case 'row':
        return localRecord
          ? encodeJson({
              table: localRecord.table,
              rowId: localRecord.rowId,
              columns: localRecord.columns,
            })
          : sourceSnapshot
            ? encodeJson(sourceSnapshot)
            : '';
    }
  }, [tab, section, record, localRecord, elements, cards, snapshot, sourceSnapshot]);

  const missingRecord =
    snapshot || message.forwardSnapshot
      ? '转发包里的消息没有独立的数据库记录'
      : message.livePush
        ? '这条消息来自 QQ 实时推送'
        : message.localSent
          ? '这条消息保存在 WeQ 的发送缓存中'
          : message.source === 'roaming'
            ? '这条消息来自漫游缓存'
            : target
              ? '找不到这条消息的数据库记录'
              : '此来源没有可查看的 QQ 数据库记录';

  const copy = async (value: string) => {
    try {
      if (!(await copyTextToClipboard(value, document))) throw new Error('剪贴板写入失败');
      toast.push({ tone: 'success', title: '已复制' });
    } catch {
      toast.push({ tone: 'error', title: '复制失败' });
    }
  };

  async function openEditor() {
    setOpeningEditor(true);
    try {
      const { data, error } = await query.refetch();
      if (error) throw error;
      if (data?.kind !== 'local' || !data.revision) throw new Error(missingRecord);
      setVisualRecord({ elements: data.elements, revision: data.revision });
    } catch (reason) {
      toast.push({
        tone: 'error',
        title: '无法编辑本地记录',
        detail: reason instanceof Error ? reason.message : String(reason),
      });
    } finally {
      setOpeningEditor(false);
    }
  }

  async function saveRecord(revision: string, next: unknown[]) {
    if (!editTarget || !onEdited) throw new Error('当前记录不可编辑。');
    setSaving(true);
    try {
      const result = await client.account.editMessageRecord.mutate({
        ...editTarget,
        revision,
        elements: next,
      });
      setUpdated(result);
      onEdited(message.id, result);
      await query.refetch();
    } finally {
      setSaving(false);
    }
  }

  const failed =
    query.isError && target ? (
      <EmptyState
        compact
        title="读取数据库记录失败"
        action={
          <button className="weq-set-btn" type="button" onClick={() => void query.refetch()}>
            重试
          </button>
        }
      />
    ) : null;
  const reading = Boolean(target) && query.isInitialLoading;
  const unavailable = reading ? (
    <p role="status">正在读取记录…</p>
  ) : (
    (failed ?? <EmptyState compact title={missingRecord} />)
  );
  const copyLabel = section === 'card' ? '复制卡片 JSON' : '复制 JSON';

  return (
    <WindowSurface
      mode="floating"
      centered
      resizeEdges
      width={720}
      title="消息详情"
      className="weq-message-detail"
      dismissOnOutside={false}
      onClose={saving ? undefined : onClose}
    >
      <div className="weq-message-detail-layout">
        <header className="weq-message-detail-header" data-window-drag-handle>
          <strong>消息详情</strong>
          <button
            type="button"
            className="icon-button"
            aria-label="关闭"
            title="关闭"
            disabled={saving}
            onClick={onClose}
          >
            <X size={17} />
          </button>
        </header>
        <div className="weq-message-detail-tabs">
          <SegmentedControl
            label="消息详情"
            options={tabs}
            value={tab}
            disabled={saving || openingEditor}
            onChange={(next) => {
              if (next !== tab) {
                setEditing(false);
                setVisualRecord(undefined);
                if (next === 'structure') setSection('elements');
              }
              setTab(next);
            }}
          />
        </div>
        <div className="weq-message-detail-content" key={tab}>
          {tab === 'body' ? (
            <div className="weq-message-detail-body">
              <div className="weq-message-detail-body-header">
                <div className="weq-message-detail-sender">
                  <Avatar
                    name={senderName || message.senderId}
                    avatarUrl={sender?.avatarUrl}
                    seed={message.senderId}
                    resolution="small"
                  />
                  <div className="weq-message-detail-sender-meta">
                    <div className="weq-message-detail-sender-name">
                      {senderName || <RecordValue value={message.senderId} numberFont />}
                    </div>
                    {message.createdAt ? (
                      <time dateTime={message.createdAt}>
                        <NumericText>{formatDateTime(message.createdAt, 'second')}</NumericText>
                      </time>
                    ) : null}
                  </div>
                </div>
                <div className="weq-message-detail-toolbar">
                  {canOpenEditor && !visualRecord ? (
                    <button
                      className="weq-set-btn"
                      type="button"
                      disabled={openingEditor}
                      onClick={() => void openEditor()}
                    >
                      <Pencil size={15} /> {openingEditor ? '读取记录中…' : '编辑本地记录'}
                    </button>
                  ) : null}
                  <button
                    className="weq-set-btn"
                    type="button"
                    onClick={() => void copy(messageContentText(elements, displayMessage.body))}
                  >
                    <Copy size={15} /> 复制正文
                  </button>
                </div>
              </div>
              {visualRecord && user && onEdited ? (
                <Suspense fallback={<p role="status">正在打开编辑器…</p>}>
                  <LocalMessageEditor
                    elements={visualRecord.elements}
                    group={editTarget?.kind === 'group'}
                    conversation={conversation}
                    user={user}
                    saving={saving}
                    onCancel={() => setVisualRecord(undefined)}
                    onSave={async (next) => {
                      await saveRecord(visualRecord.revision, next);
                      setVisualRecord(undefined);
                    }}
                  />
                </Suspense>
              ) : elements.some(
                  (element) =>
                    element.type &&
                    !element.type.startsWith('grayTip') &&
                    element.type !== 'unknown',
                ) ? (
                <QqMessageContent
                  elements={elements}
                  sendTimeMs={Date.parse(message.createdAt) || 0}
                  msgId={message.msgId ?? message.id}
                  msgSeq={message.msgSeq}
                  galleryKey={message.id}
                  conversation={conversation}
                  forwardRecord={forwardRecord}
                  isSender={isSender}
                  preserveOrder
                />
              ) : (
                renderDefaultMessageContent(displayMessage)
              )}
            </div>
          ) : null}
          {tab === 'dress' ? (
            <MessageDecorationCard decoration={message.decoration ?? null} />
          ) : null}
          {tab === 'metadata' ? (
            localRecord ? (
              <Metadata record={localRecord} />
            ) : sourceSnapshot ? (
              <Metadata record={snapshotRecordFields(sourceSnapshot)} snapshot />
            ) : (
              unavailable
            )
          ) : null}
          {tab === 'structure' ? (
            <div className="weq-message-detail-structure">
              <nav className="weq-message-detail-nav" aria-label="结构化数据">
                {sections
                  .filter(([id]) => id !== 'card' || cards.length > 0)
                  .filter(
                    ([id]) =>
                      id !== 'cache' || Boolean(snapshot?.subMsgs?.length || record?.cache.length),
                  )
                  .map(([id, name, Icon]) => (
                    <button
                      key={id}
                      type="button"
                      className={`weq-cvs-nav-item${section === id ? ' is-on' : ''}`}
                      aria-current={section === id ? 'true' : undefined}
                      disabled={saving}
                      onClick={() => {
                        setEditing(false);
                        setSection(id);
                      }}
                    >
                      <span className="weq-cvs-nav-icon" aria-hidden="true">
                        <Icon size={16} />
                      </span>
                      <span>
                        {id === 'row' && sourceSnapshot
                          ? snapshot
                            ? '转发快照'
                            : '缓存记录'
                          : name}
                      </span>
                    </button>
                  ))}
              </nav>
              <div className="weq-message-detail-data">
                {formatted || canEdit ? (
                  <div className="weq-message-detail-toolbar">
                    {formatted ? (
                      <button
                        className="weq-set-btn"
                        type="button"
                        onClick={() => void copy(formatted)}
                      >
                        <Copy size={15} /> {copyLabel}
                      </button>
                    ) : null}
                    {section === 'elements' && canEdit && !editing ? (
                      <button
                        className="weq-set-btn"
                        type="button"
                        onClick={() => setEditing(true)}
                      >
                        <Pencil size={15} /> 修改本地记录
                      </button>
                    ) : null}
                  </div>
                ) : null}
                {editing && canEdit && target && localRecord && revision ? (
                  <MsgElementEditor
                    embedded
                    msgId={target.msgId}
                    elements={localRecord.elements}
                    onClose={() => setEditing(false)}
                    onSave={(next) => saveRecord(revision, next)}
                  />
                ) : formatted ? (
                  <>
                    <pre>{formatted.slice(0, maxJsonPreview)}</pre>
                    {formatted.length > maxJsonPreview ? (
                      <p>预览已截短，可复制完整 JSON。</p>
                    ) : null}
                  </>
                ) : (
                  unavailable
                )}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </WindowSurface>
  );
}
