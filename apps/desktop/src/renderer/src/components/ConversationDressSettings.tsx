import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import type { DressConversationEntry, DressConversationSlot, DressMallItem } from '@weq/service';
import { type client, trpc } from '../trpc/client';
import { accountBinding } from '../lib/clientPreferences';
import { useAppDialog } from '../lib/dialogUtils';
import { pickAccountFile } from '../lib/accountFilePicker';
import { IS_WEB } from '../lib/target.shared';
import { dressUrl } from '../lib/resourceUrl';
import { conversationDressLabel } from '../lib/conversationDress';
import { useDevelopmentDressTools } from '../hooks/useDevelopmentDressTools';
import { resolveChatBackdrop } from '../hooks/useDressSkin';
import { ChatBackdrop, ScreenWidget } from './ChatBackdrop';
import { DressOpacityControl } from './DressOpacityControl';
import { DressSearchForm } from './DressSearchForm';
import { SegmentedControl } from './SegmentedControl';
import { ShimmerImage } from './ShimmerImage';
import '../styles/dressup.css';

const LABELS = {
  callbg: '通话背景',
  background: '聊天背景',
  screen: '浮屏挂件',
} satisfies Record<DressConversationSlot, string>;

const MODES = [
  { value: 'global', label: '跟随全局' },
  { value: 'custom', label: '单独选择' },
  { value: 'off', label: '不使用' },
] as const;

type OverrideInput = Parameters<typeof client.account.dressup.setConversationOverride.mutate>[0];
type OverrideChange = {
  [K in DressConversationSlot]: Pick<Extract<OverrideInput, { slot: K }>, 'slot' | 'value'>;
}[DressConversationSlot];
type CommitResult = { entry?: DressConversationEntry };

function dressPreview(
  entry: DressConversationEntry | undefined,
  slot: DressConversationSlot,
  qqBackground: string,
) {
  const backdrop = resolveChatBackdrop(undefined, qqBackground, entry);
  const call = slot === 'callbg' ? entry?.callbg : undefined;
  const poster = call && call !== 'off' ? dressUrl(call.imageUrl) : '';
  const image = slot === 'background' ? backdrop.imageUrl : poster;
  const video =
    slot === 'background'
      ? backdrop.videoUrl
      : call && call !== 'off'
        ? dressUrl(call.videoUrl)
        : '';
  const widget = slot === 'screen' ? backdrop.widgetId : '';
  const key = video
    ? `video:${video}`
    : image
      ? `image:${image}`
      : widget
        ? `widget:${widget}`
        : '';
  return { backdrop, image, video, widget, key };
}

function CallBackgroundPicker({
  online,
  busy,
  onChoose,
}: {
  online: boolean;
  busy: boolean;
  onChoose: (item: DressMallItem) => void;
}) {
  const [draft, setDraft] = useState('');
  const [keyword, setKeyword] = useState('');
  const rank = trpc.account.dressup.rank.useQuery({ kind: 'callbg' }, { enabled: !keyword });
  const search = trpc.account.dressup.search.useQuery(
    { kind: 'callbg', keyword },
    { enabled: Boolean(keyword) && online, retry: false },
  );
  const query = keyword ? search : rank;
  const items = (query.data?.items ?? []).filter(
    (item) => item.previewLargeUrl || item.previewUrl || item.videoUrl,
  );

  return (
    <>
      {online || keyword ? (
        <DressSearchForm
          label="搜索通话背景"
          value={draft}
          onChange={setDraft}
          onSearch={setKeyword}
          disabled={!online}
          maxLength={50}
        />
      ) : null}
      {query.isInitialLoading ? <p role="status">正在加载通话背景</p> : null}
      {query.error ? (
        <button type="button" className="weq-set-btn" onClick={() => void query.refetch()}>
          加载通话背景失败，重试
        </button>
      ) : null}
      {keyword && !online ? (
        <button
          type="button"
          className="weq-set-btn"
          onClick={() => {
            setDraft('');
            setKeyword('');
          }}
        >
          返回热门通话背景
        </button>
      ) : null}
      {query.isSuccess && items.length === 0 ? <p>没有可用的通话背景</p> : null}
      <div className="weq-cvs-dress-options">
        {items.map((item) => {
          const image = dressUrl(item.previewLargeUrl || item.previewUrl);
          return (
            <button type="button" key={item.itemId} disabled={busy} onClick={() => onChoose(item)}>
              <span className="weq-cvs-dress-option-preview">
                {image ? <ShimmerImage src={image} alt="" loading="lazy" /> : null}
              </span>
              <span>{item.name || `通话背景 ${item.itemId}`}</span>
            </button>
          );
        })}
      </div>
    </>
  );
}

function ScreenWidgetPicker({
  busy,
  onChoose,
}: {
  busy: boolean;
  onChoose: (widgetId: string) => void;
}) {
  const widgets = trpc.account.dressup.widgets.useQuery(undefined, { staleTime: Infinity });
  return (
    <>
      {widgets.isInitialLoading ? <p role="status">正在加载浮屏挂件</p> : null}
      {widgets.error ? (
        <button type="button" className="weq-set-btn" onClick={() => void widgets.refetch()}>
          加载浮屏挂件失败，重试
        </button>
      ) : null}
      <div className="weq-cvs-dress-options">
        {(widgets.data ?? []).map(({ id }) => (
          <button type="button" key={id} disabled={busy} onClick={() => onChoose(id)}>
            <ScreenWidget widgetId={id} className="weq-cvs-dress-widget" preserveCanvas />
            <span>挂件 {id}</span>
          </button>
        ))}
      </div>
    </>
  );
}

function ConversationDressRow({
  slot,
  entry,
  qqBackground,
  online,
  busy,
  onSave,
  onOpacity,
  onPick,
}: {
  slot: DressConversationSlot;
  entry: DressConversationEntry;
  qqBackground: string;
  online: boolean;
  busy: boolean;
  onSave: (change: OverrideChange) => Promise<CommitResult | null>;
  onOpacity: (slot: 'background' | 'screen', opacity: number) => Promise<CommitResult | null>;
  onPick: () => Promise<CommitResult | null>;
}) {
  const id = useId();
  const previewRef = useRef<HTMLDivElement>(null);
  const revealCover = useRef<HTMLDivElement>(null);
  const [choosing, setChoosing] = useState(false);
  const [changedAsset, setChangedAsset] = useState('');
  const value = entry[slot];
  const selection = value && value !== 'off' ? value : undefined;
  const mode = choosing || selection ? 'custom' : value === 'off' ? 'off' : 'global';
  const label = LABELS[slot];
  const background = slot === 'background' ? entry.background : undefined;
  const screen = slot === 'screen' ? entry.screen : undefined;
  const { backdrop, image, video, widget, key: asset } = dressPreview(entry, slot, qqBackground);
  const revealPending = !choosing && Boolean(asset) && changedAsset === asset;
  const opacity =
    background && background !== 'off'
      ? background.opacity
      : screen && screen !== 'off'
        ? screen.opacity
        : 1;

  const reveal = useCallback(
    (ready: boolean) => {
      if (!revealPending) return;
      setChangedAsset((current) => (current === asset ? '' : current));
      const cover = revealCover.current;
      const motion = cover?.ownerDocument.defaultView?.matchMedia(
        '(prefers-reduced-motion: reduce)',
      );
      if (!ready || !cover?.animate || !motion || motion.matches) return;

      // 位移遮片，保持视频和带磨砂的底图在固定位置。
      const animation = cover.animate(
        [{ transform: 'translateX(0)' }, { transform: 'translateX(100%)' }],
        { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'backwards' },
      );
      const cancelWhenReduced = () => {
        if (motion.matches) animation.cancel();
      };
      const release = () => motion.removeEventListener('change', cancelWhenReduced);
      motion.addEventListener('change', cancelWhenReduced);
      void animation.finished.then(release, release);
    },
    [asset, revealPending],
  );

  useLayoutEffect(() => {
    const preview = previewRef.current;
    if (!revealPending || !preview) return;
    if (preview.ownerDocument.defaultView?.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      reveal(false);
      return;
    }
    if (widget) return;
    let active = true;
    const finish = (ready: boolean) => {
      if (!active) return;
      active = false;
      reveal(ready);
    };
    const ready = () => finish(true);
    const failed = () => finish(false);

    const player = video ? preview.querySelector('video') : null;
    if (player) {
      if (player.error) failed();
      else if (player.readyState >= player.HAVE_CURRENT_DATA) ready();
      else {
        player.addEventListener('loadeddata', ready, { once: true });
        player.addEventListener('canplay', ready, { once: true });
        player.addEventListener('error', failed, { once: true });
      }
      return () => {
        active = false;
        player.removeEventListener('loadeddata', ready);
        player.removeEventListener('canplay', ready);
        player.removeEventListener('error', failed);
      };
    }

    if (image) {
      // 聊天底图由 CSS 绘制，预览只有在相同资源解码后才揭开。
      const displayedImage = preview.querySelector('img');
      const decoded = displayedImage ?? preview.ownerDocument.createElement('img');
      if (!displayedImage) decoded.src = image;
      void decoded.decode().then(ready, failed);
    } else failed();
    return () => {
      active = false;
    };
  }, [image, reveal, revealPending, video, widget]);

  function applySelection(result: CommitResult | null) {
    if (!result) return;
    const next = dressPreview(result.entry, slot, qqBackground).key;
    setChangedAsset(next === asset ? '' : next);
    setChoosing(false);
  }

  async function save(change: OverrideChange) {
    applySelection(await onSave(change));
  }

  return (
    <section className="weq-cvs-dress-row" aria-labelledby={id}>
      <div className="weq-cvs-dress-head">
        <div>
          <h3 id={id}>{label}</h3>
          {selection ? <small>{conversationDressLabel(entry, slot)}</small> : null}
        </div>
        <SegmentedControl
          label={`本会话${label}`}
          value={mode}
          options={MODES}
          disabled={busy}
          onChange={(next) => {
            if (next === mode) return;
            if (next === 'custom') setChoosing(true);
            else void save({ slot, value: next === 'off' ? 'off' : null });
          }}
        />
      </div>
      {selection && !choosing ? (
        <>
          <div
            className="weq-cvs-dress-preview"
            ref={previewRef}
            data-reveal-pending={revealPending || undefined}
          >
            {slot === 'callbg' ? (
              video ? (
                <video
                  key={asset}
                  src={video}
                  poster={image || undefined}
                  autoPlay
                  muted
                  loop
                  playsInline
                />
              ) : (
                <ShimmerImage key={asset} src={image} alt="" />
              )
            ) : (
              <ChatBackdrop
                key={asset}
                {...backdrop}
                imageUrl={image}
                videoUrl={video}
                widgetId={widget}
                onWidgetReady={slot === 'screen' ? reveal : undefined}
                backgroundFollowsGlobal
                widgetFollowsGlobal
              />
            )}
            <div
              key={`reveal:${asset}`}
              ref={revealCover}
              className="weq-cvs-dress-reveal-cover"
              aria-hidden="true"
            />
          </div>
          {slot !== 'callbg' ? (
            <DressOpacityControl
              kind={slot === 'background' ? 'background' : 'widget'}
              value={opacity}
              previewRef={previewRef}
              disabled={busy}
              onCommit={async (next) => {
                await onOpacity(slot, next);
              }}
            />
          ) : null}
          <button
            type="button"
            className="weq-set-btn weq-set-btn-sm"
            disabled={busy}
            onClick={() => setChoosing(true)}
          >
            更换{label}
          </button>
        </>
      ) : null}
      {choosing ? (
        <>
          {slot === 'background' ? (
            <div className="weq-cvs-dress-pick-actions">
              <button
                type="button"
                className="weq-set-btn"
                disabled={busy || !qqBackground}
                title={qqBackground ? undefined : '该账号尚未设置 QQ 聊天背景'}
                onClick={() => void save({ slot: 'background', value: { source: 'qq', opacity } })}
              >
                选择 QQ 同款
              </button>
              <button
                type="button"
                className="weq-set-btn"
                disabled={busy}
                onClick={async () => {
                  applySelection(await onPick());
                }}
              >
                选择图片或视频
              </button>
            </div>
          ) : null}
          {slot === 'callbg' ? (
            <CallBackgroundPicker
              online={online}
              busy={busy}
              onChoose={(item) =>
                void save({
                  slot: 'callbg',
                  value: {
                    itemId: item.itemId,
                    name: item.name,
                    imageUrl: item.previewLargeUrl || item.previewUrl,
                    videoUrl: item.videoUrl ?? '',
                  },
                })
              }
            />
          ) : null}
          {slot === 'screen' ? (
            <ScreenWidgetPicker
              busy={busy}
              onChoose={(widgetId) =>
                void save({
                  slot: 'screen',
                  value: { widgetId, opacity },
                })
              }
            />
          ) : null}
        </>
      ) : null}
    </section>
  );
}

export function ConversationDressSettings({
  kind,
  conv,
  title,
  initialSlot,
}: Pick<DressConversationEntry, 'kind' | 'conv' | 'title'> & {
  initialSlot?: DressConversationSlot;
}) {
  const binding = useRef(accountBinding());
  const dialog = useAppDialog();
  const utils = trpc.useUtils();
  const tools = useDevelopmentDressTools();
  const state = trpc.account.dressup.getState.useQuery(undefined, { staleTime: 60_000 });
  const setOverride = trpc.account.dressup.setConversationOverride.useMutation();
  const setOpacity = trpc.account.dressup.setConversationOpacity.useMutation();
  const pickBackground = trpc.account.dressup.pickConversationBackground.useMutation();
  const saving = useRef(false);
  const [busy, setBusy] = useState(false);
  const initialRow = useRef<HTMLDivElement>(null);
  const loaded = Boolean(state.data);
  const showCallBackground = tools && kind === 'c2c';
  useLayoutEffect(() => {
    if (loaded) initialRow.current?.scrollIntoView?.({ block: 'nearest' });
  }, [loaded, initialSlot, showCallBackground]);
  const target = { ...binding.current, kind, conv, title: title.trim().slice(0, 256) || conv };
  const conversationKey = `${kind}:${conv}`;
  const entry = state.data?.conversationOverrides?.[conversationKey] ?? target;
  const slots: DressConversationSlot[] = showCallBackground
    ? ['callbg', 'background', 'screen']
    : ['background', 'screen'];

  async function commit(
    run: () => Promise<Record<string, DressConversationEntry> | null>,
  ): Promise<CommitResult | null> {
    if (saving.current) return null;
    saving.current = true;
    setBusy(true);
    try {
      const result = await run();
      if (!result || accountBinding() !== binding.current) return null;
      utils.account.dressup.getState.setData(undefined, (current) =>
        current ? { ...current, conversationOverrides: result } : current,
      );
      return { entry: result[conversationKey] };
    } catch (error) {
      dialog.error('保存会话装扮失败', error instanceof Error ? error.message : String(error));
      return null;
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  if (!state.data) {
    return state.error ? (
      <button type="button" className="weq-set-btn" onClick={() => void state.refetch()}>
        读取装扮失败，重试
      </button>
    ) : (
      <p role="status">正在读取装扮</p>
    );
  }

  return (
    <div className="weq-cvs-dress">
      {slots.map((slot) => (
        <div key={`${conversationKey}:${slot}`} ref={slot === initialSlot ? initialRow : undefined}>
          <ConversationDressRow
            slot={slot}
            entry={entry}
            qqBackground={state.data.own.chatBgUrl}
            online={state.data.qqOnline}
            busy={busy}
            onSave={(change) => commit(() => setOverride.mutateAsync({ ...target, ...change }))}
            onOpacity={(slot, opacity) =>
              commit(() => setOpacity.mutateAsync({ ...target, slot, opacity }))
            }
            onPick={() =>
              commit(async () => {
                const file = IS_WEB ? await pickAccountFile('file') : undefined;
                if (IS_WEB && !file) return null;
                return pickBackground.mutateAsync({ ...target, path: file?.path });
              })
            }
          />
        </div>
      ))}
    </div>
  );
}
