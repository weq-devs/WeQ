import { useContext, useEffect, useMemo, useState } from 'react';
import type { AutoOcrMode, AutoOcrTarget } from '@weq/service';
import { classifyChatType } from '@weq/codec';
import { Pencil, Save } from 'lucide-react';
import { NumericText } from '../NumericText';
import { SegmentedControl } from '../SegmentedControl';
import { ToolSurface } from '../ToolSurface';
import { PageShell } from '../PageShell';
import { useTabActive } from '../RetainedTabs.shared';
import { useAppLock } from '../../state/lock';
import { trpc } from '../../trpc/client';
import { ConversationPicker } from '../../views/export/ConversationPicker';
import { convAvatarUrl, fmtCount, type PickItem } from '../../views/export/types';
import { QueryError, Row, Toggle } from './controls';
import { BeforeLoginSettingsContext } from './controls.shared';
import '../../styles/typing-status-settings.css';

const AUTO_MODE_OPTIONS: { value: AutoOcrMode; label: string }[] = [
  { value: 'off', label: '关闭' },
  { value: 'preview', label: '预览时' },
  { value: 'cached', label: '缓存时' },
  { value: 'received', label: '收到时' },
];

interface ConvWire {
  chatType: string | number;
  targetUid: string;
  targetUin: string;
  targetDisplayName: string;
  messageCount?: number;
}

function targetKey(kind: 'c2c' | 'group', id: string): string {
  return `${kind}:${id}`;
}

function parseTargetKey(key: string): { kind: 'c2c' | 'group'; id: string } | null {
  if (key.startsWith('group:')) return { kind: 'group', id: key.slice('group:'.length) };
  if (key.startsWith('c2c:')) return { kind: 'c2c', id: key.slice('c2c:'.length) };
  return null;
}

function sameIds(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((id) => right.has(id));
}

function modeDescription(mode: AutoOcrMode): string {
  switch (mode) {
    case 'preview':
      return '打开聊天图片预览时在后台自动识别并缓存；原图结果会覆盖缩略图结果。';
    case 'cached':
      return '图片缩略图或原图写入本地缓存后自动识别；原图到达时会覆盖缩略图结果。';
    case 'received':
      return '收到任意会话的新图片消息时自动识别并缓存，遵循上方识别方式与并发设置。';
    default:
      return '关闭全局自动 OCR。所有会话已缓存的图片识别结果仍会自动提供给 MCP 读取。';
  }
}

export function OcrAutoSetting() {
  const active = useTabActive();
  const beforeLogin = useContext(BeforeLoginSettingsContext);
  const locked = useAppLock((state) => state.locked);
  const utils = trpc.useUtils();

  const settings = trpc.bootstrap.getSettings.useQuery(undefined, {
    enabled: active,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const account = trpc.account.getAccountConfig.useQuery(undefined, {
    enabled: active && !beforeLogin,
  });

  const setAutoMode = trpc.bootstrap.setOcrAutoMode.useMutation();
  const setAutoIncludeStickers = trpc.bootstrap.setOcrAutoIncludeStickers.useMutation();
  const setAutoReceivedTargets = trpc.bootstrap.setOcrAutoReceivedTargets.useMutation();
  const [error, setError] = useState<string | null>(null);

  const autoMode: AutoOcrMode = settings.data?.ocr.autoMode ?? 'off';
  const includeStickers = settings.data?.ocr.autoIncludeStickers ?? false;
  const accountUin = beforeLogin ? undefined : account.data?.uin;
  const accountConfigId = beforeLogin ? undefined : account.data?.configId;
  const sourceKey = JSON.stringify([accountUin, accountConfigId]);

  const [editorSource, setEditorSource] = useState<string | null>(null);
  const editing = editorSource === sourceKey && active && !locked && autoMode !== 'received';
  const busy =
    setAutoMode.isLoading || setAutoIncludeStickers.isLoading || setAutoReceivedTargets.isLoading;
  const pickerUnavailable =
    busy ||
    settings.isLoading ||
    !accountUin ||
    !accountConfigId ||
    account.isError ||
    !active ||
    locked;

  useEffect(() => {
    if (!active || locked || autoMode === 'received' || editorSource !== sourceKey) {
      setEditorSource(null);
    }
  }, [active, locked, autoMode, editorSource, sourceKey]);

  const conversations = trpc.account.listConversationsWithCount.useQuery(undefined, {
    enabled: editing,
    refetchOnWindowFocus: false,
  });

  const savedTargets = useMemo<AutoOcrTarget[]>(() => {
    if (!accountUin || !accountConfigId) return [];
    return (settings.data?.ocr.autoReceivedTargets ?? []).filter(
      (item) => item.accountUin === accountUin && item.accountConfigId === accountConfigId,
    );
  }, [settings.data?.ocr.autoReceivedTargets, accountUin, accountConfigId]);

  const savedIds = useMemo(
    () => new Set(savedTargets.map((item) => targetKey(item.kind, item.id))),
    [savedTargets],
  );

  const items = useMemo<PickItem[]>(() => {
    const list: PickItem[] = [];
    const seen = new Set<string>();
    for (const c of (conversations.data ?? []) as ConvWire[]) {
      if (!c.targetUid) continue;
      const type = classifyChatType(c.chatType);
      if (type !== 'group' && type !== 'direct') continue;
      const kind = type === 'group' ? ('group' as const) : ('c2c' as const);
      const id = targetKey(kind, c.targetUid);
      if (seen.has(id)) continue;
      seen.add(id);
      const count = Number(c.messageCount ?? 0);
      list.push({
        id,
        name: c.targetDisplayName || c.targetUid,
        avatarUrl: convAvatarUrl(kind, c.targetUid, c.targetUin),
        kind,
        uin: c.targetUin,
        total: count,
        meta: `${fmtCount(count)} 条 · ${kind === 'group' ? '群聊' : '私聊'}`,
      });
    }
    for (const saved of savedTargets) {
      const id = targetKey(saved.kind, saved.id);
      if (seen.has(id)) continue;
      seen.add(id);
      list.push({
        id,
        name: saved.name || saved.id,
        avatarUrl: convAvatarUrl(saved.kind, saved.id),
        kind: saved.kind,
        meta: saved.kind === 'group' ? '群聊' : '私聊',
      });
    }
    return list;
  }, [conversations.data, savedTargets]);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!editing) {
      setSelected((current) => (sameIds(current, savedIds) ? current : new Set(savedIds)));
    }
  }, [savedIds, editing]);

  const dirty = useMemo(() => !sameIds(selected, savedIds), [selected, savedIds]);

  async function save(write: () => Promise<unknown>) {
    setError(null);
    try {
      await write();
      await utils.bootstrap.getSettings.invalidate();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  async function onSaveTargets(): Promise<void> {
    if (pickerUnavailable || !editing || conversations.isLoading || conversations.error) return;
    if (!accountUin || !accountConfigId) return;
    const byId = new Map(items.map((item) => [item.id, item]));
    const savedById = new Map(savedTargets.map((item) => [targetKey(item.kind, item.id), item]));
    const targets: AutoOcrTarget[] = [];
    for (const key of [...selected].sort()) {
      const parsed = parseTargetKey(key);
      if (!parsed) continue;
      targets.push({
        accountUin,
        accountConfigId,
        kind: parsed.kind,
        id: parsed.id,
        name: byId.get(key)?.name ?? savedById.get(key)?.name ?? parsed.id,
      });
    }
    await save(async () => {
      await setAutoReceivedTargets.mutateAsync({
        expectedAccountUin: accountUin,
        expectedAccountConfigId: accountConfigId,
        targets,
      });
      setEditorSource(null);
    });
  }

  return (
    <>
      <Row
        settingId="ocr-auto-mode"
        label="图片消息自动 OCR"
        desc={modeDescription(autoMode)}
        control={
          <SegmentedControl<AutoOcrMode>
            label="图片消息自动 OCR"
            value={autoMode}
            disabled={!settings.data || busy}
            options={AUTO_MODE_OPTIONS}
            onChange={(mode) => void save(() => setAutoMode.mutateAsync({ mode }))}
          />
        }
      />
      {autoMode !== 'received' ? (
        <Row
          settingId="ocr-auto-received-targets"
          label="指定会话收到时自动 OCR"
          indent
          desc={
            !accountUin || !accountConfigId ? (
              '当前没有打开的账号，暂时无法编辑会话范围。'
            ) : savedIds.size > 0 ? (
              <NumericText>{`已选择 ${savedIds.size} 个会话，这些会话收到新图片时会立即自动识别并缓存。`}</NumericText>
            ) : (
              '为重要群聊或私聊单独开启收到图片时立即自动 OCR。'
            )
          }
          control={
            <button
              type="button"
              className="weq-set-btn"
              disabled={pickerUnavailable}
              aria-label="编辑指定会话收到时自动 OCR 的会话范围"
              onClick={() => {
                setSelected(new Set(savedIds));
                setEditorSource(sourceKey);
              }}
            >
              <Pencil size={14} aria-hidden="true" />
              编辑会话
            </button>
          }
        />
      ) : null}
      <Row
        settingId="ocr-auto-include-stickers"
        desc="自动 OCR 同时处理聊天中的图片表情；关闭时仅处理普通图片消息。"
        control={
          <Toggle
            label="包含图片表情"
            checked={includeStickers}
            disabled={!settings.data || busy}
            onChange={(enabled) => void save(() => setAutoIncludeStickers.mutateAsync({ enabled }))}
          />
        }
      />
      {error ? <p role="alert">{error}</p> : null}
      {editing ? (
        <ToolSurface
          title="指定会话收到时自动 OCR"
          presentation="modal"
          draft={dirty ? [...selected].sort() : null}
          busy={setAutoReceivedTargets.isLoading}
          onClose={() => setEditorSource(null)}
        >
          {(requestClose) => (
            <div className="weq-typing-settings-tool">
              <PageShell
                title="指定会话收到时自动 OCR"
                onClose={requestClose}
                actions={
                  <button
                    type="button"
                    className="weq-set-btn weq-set-btn-primary"
                    disabled={
                      pickerUnavailable || conversations.isLoading || Boolean(conversations.error)
                    }
                    onClick={() => void onSaveTargets()}
                  >
                    <Save size={14} aria-hidden="true" />
                    保存选择
                  </button>
                }
              >
                <div className="weq-typing-settings-tool-body">
                  {conversations.error ? (
                    <QueryError
                      message={conversations.error.message}
                      retryLabel="重试读取会话"
                      retrying={conversations.isFetching}
                      onRetry={() => void conversations.refetch()}
                    />
                  ) : null}
                  <fieldset disabled={pickerUnavailable} className="weq-typing-settings-picker">
                    <ConversationPicker
                      items={items}
                      loading={conversations.isLoading}
                      selected={selected}
                      onChange={setSelected}
                      emptyText="暂无可选择的群聊或私聊会话"
                    />
                  </fieldset>
                </div>
              </PageShell>
            </div>
          )}
        </ToolSurface>
      ) : null}
    </>
  );
}
