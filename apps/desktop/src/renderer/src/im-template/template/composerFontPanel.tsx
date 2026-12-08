import { Check, Plus, Trash2, Type } from 'lucide-react';
import { useId, useState, type RefObject } from 'react';
import { EmptyState } from '../../components/EmptyState';
import { EditorDialog } from '../../components/EditorDialog';
import { ConversationActionsMenu } from '../../components/ConversationActionsMenu';
import { DressSearchForm } from '../../components/DressSearchForm';
import { ShimmerImage } from '../../components/ShimmerImage';
import { observeCompactToolbar } from '../../components/CompactToolbar.shared';
import { ActionIcon } from '../../components/qq-actions/shared';
import { dressUrl } from '../../lib/resourceUrl';
import { trpc } from '../../trpc/client';
import { useFontFamily, type useComposerFont } from './composerFontPanel.shared';
import '../../styles/dressup.css';
import '../../styles/composer-font.css';

const FONT_EXAMPLE = '字体预览 Aa';
const FONT_SIZE_OPTIONS = [
  { value: 'mixed', label: '大小字' },
  { value: 'huge', label: '特大字' },
] as const;

type FontOption = {
  value: 'default' | number;
  name: string;
  preview?: string;
  localFont?: { itemId: number; deriveVersion?: number };
};

function FontSample({ item }: { item: FontOption }) {
  const family = useFontFamily(
    item.preview ? 0 : (item.localFont?.itemId ?? 0),
    item.localFont?.deriveVersion,
  );
  return (
    <span className="composer-preview-cover composer-font-sample" aria-hidden>
      {item.preview ? (
        <ShimmerImage src={dressUrl(item.preview)} alt="" loading="lazy" draggable={false} />
      ) : (
        <span style={family ? { fontFamily: family } : undefined}>{FONT_EXAMPLE}</span>
      )}
    </span>
  );
}

export function ComposerFontPanel({
  panelRef,
  font,
}: {
  panelRef: RefObject<HTMLDivElement | null>;
  font: ReturnType<typeof useComposerFont>;
}) {
  const { development, preferences, selected } = font;
  const id = useId();
  const [adding, setAdding] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; itemId: number } | null>(null);
  const utils = trpc.useUtils();
  const save = trpc.bootstrap.setComposerFont.useMutation({
    onSuccess: (composerFont) => {
      utils.bootstrap.getSettings.setData(undefined, (data) =>
        data ? { ...data, composerFont } : data,
      );
    },
  });
  const remove = trpc.account.dressup.removeComposerFont.useMutation({
    onSuccess: async (composerFont) => {
      utils.bootstrap.getSettings.setData(undefined, (data) =>
        data ? { ...data, composerFont } : data,
      );
      await utils.account.dressup.getState.invalidate();
    },
  });
  const fonts = font.fonts ?? [];
  const options: FontOption[] = [{ value: 'default', name: '默认字体', ...font.defaultPreview }];
  if (development) {
    for (const item of fonts) {
      if (item.itemId > 0xffff) continue;
      options.push({
        value: item.itemId,
        name: item.name || `字体 ${item.itemId}`,
        preview: item.previewUrl,
        localFont: item,
      });
    }
  }
  const disabled = !preferences || save.isLoading || remove.isLoading;

  return (
    <div
      ref={panelRef}
      className="emoji-panel composer-font-panel"
      role="group"
      aria-label="个性字体"
    >
      <header ref={observeCompactToolbar} className="emoji-panel-header">
        <h3>个性字体</h3>
        {development ? (
          <div className="emoji-header-actions">
            <ActionIcon label="添加个性字体" text="添加" onClick={() => setAdding(true)}>
              <Plus size={16} />
            </ActionIcon>
          </div>
        ) : null}
      </header>
      <div className="emoji-panel-body composer-preview-section">
        <div className="composer-preview-grid" role="radiogroup" aria-label="选择字体">
          {options.map((item) => {
            const itemId = typeof item.value === 'number' ? item.value : undefined;
            return (
              <label
                key={item.value}
                className="composer-preview-card composer-font-option"
                onContextMenu={
                  itemId
                    ? (event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        setMenu({ x: event.clientX, y: event.clientY, itemId });
                      }
                    : undefined
                }
                onKeyDown={
                  itemId
                    ? (event) => {
                        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))
                          return;
                        event.preventDefault();
                        const rect = event.currentTarget.getBoundingClientRect();
                        setMenu({ x: rect.left, y: rect.bottom, itemId });
                      }
                    : undefined
                }
              >
                <input
                  type="radio"
                  name={id}
                  checked={item.value === selected}
                  disabled={disabled}
                  aria-haspopup={itemId ? 'menu' : undefined}
                  onChange={() => save.mutate({ choice: item.value })}
                />
                <FontSample item={item} />
                <span className="composer-font-option-label">
                  <span className="composer-preview-name" title={item.name}>
                    {item.name}
                  </span>
                </span>
                <Check className="composer-font-check" size={14} aria-hidden />
              </label>
            );
          })}
        </div>
      </div>
      <div className="composer-font-sizes" role="group" aria-label="字号特效">
        <span className="composer-font-sizes-label" aria-hidden>
          字号特效
        </span>
        {FONT_SIZE_OPTIONS.map(({ value, label }) => {
          const active = preferences?.size === value;
          return (
            <button
              key={value}
              type="button"
              aria-pressed={active}
              disabled={disabled}
              onClick={() => save.mutate({ size: active ? 'none' : value })}
            >
              {label}
            </button>
          );
        })}
      </div>
      {menu ? (
        <ConversationActionsMenu
          x={menu.x}
          y={menu.y}
          label="个性字体操作"
          onClose={() => setMenu(null)}
          actions={[
            {
              label: '删除',
              icon: <Trash2 size={15} />,
              danger: 'outline',
              disabled,
              action: () => remove.mutate({ itemId: menu.itemId }),
            },
          ]}
        />
      ) : null}
      {remove.error || save.error ? (
        <div className="composer-font-error" role="alert">
          {(remove.error ?? save.error)?.message}
        </div>
      ) : null}
      {adding ? (
        <ComposerFontCatalog
          installedIds={new Set(fonts.map(({ itemId }) => itemId))}
          onClose={() => setAdding(false)}
        />
      ) : null}
    </div>
  );
}

function ComposerFontCatalog({
  installedIds,
  onClose,
}: {
  installedIds: ReadonlySet<number>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState('');
  const [keyword, setKeyword] = useState('');
  const utils = trpc.useUtils();
  const rank = trpc.account.dressup.rank.useQuery({ kind: 'font' }, { enabled: !keyword });
  const search = trpc.account.dressup.search.useQuery(
    { kind: 'font', keyword },
    { enabled: !!keyword, retry: false },
  );
  const install = trpc.account.dressup.installFont.useMutation({
    onSuccess: async () => {
      await utils.account.dressup.getState.invalidate();
    },
  });
  const catalog = keyword ? search : rank;
  const items = (catalog.data?.items ?? []).filter(({ itemId }) => itemId > 0 && itemId <= 0xffff);
  return (
    <EditorDialog
      title="添加个性字体"
      width={720}
      bodyClassName="composer-font-catalog-dialog"
      onClose={onClose}
    >
      <DressSearchForm
        label="搜索聊天字体"
        maxLength={50}
        value={draft}
        onChange={setDraft}
        onSearch={setKeyword}
      />
      {install.error ? <div role="alert">{install.error.message}</div> : null}
      {catalog.isFetching && !items.length ? (
        <div className="emoji-state" role="status">
          加载中…
        </div>
      ) : !items.length ? (
        <EmptyState compact icon={<Type />} title={catalog.error?.message ?? '没有找到聊天字体'} />
      ) : (
        <div className="weq-dress-grid composer-font-catalog">
          {items.map((item) => {
            const added = installedIds.has(item.itemId);
            const preview = item.previewLargeUrl || item.previewUrl;
            const installing = install.isLoading && install.variables?.itemId === item.itemId;
            const action = added ? '已添加' : installing ? '添加中…' : '添加';
            return (
              <button
                key={item.itemId}
                type="button"
                className="weq-dress-card"
                disabled={added || install.isLoading}
                onClick={() =>
                  install.mutate({
                    itemId: item.itemId,
                    name: item.name,
                    previewUrl: preview || undefined,
                  })
                }
              >
                <span className="weq-dress-card-preview" aria-hidden>
                  {preview ? (
                    <ShimmerImage src={dressUrl(preview)} alt="" loading="lazy" decoding="async" />
                  ) : (
                    <span>{FONT_EXAMPLE}</span>
                  )}
                </span>
                <span className="weq-dress-card-body">
                  <strong title={item.name}>{item.name}</strong>
                </span>
                <span className="composer-font-catalog-action">{action}</span>
              </button>
            );
          })}
        </div>
      )}
    </EditorDialog>
  );
}
