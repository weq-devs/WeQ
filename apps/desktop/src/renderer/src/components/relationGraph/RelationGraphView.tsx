// @ts-nocheck
/**
 * 联系人页的关系图谱区。
 *
 * 默认落地是 {@link RelationHome}（名片背景 + 一个显眼的「查看群交集」入口），
 * 点进去才切到四种视图：
 *  - 群友圈子 / 群聊网络：原来的 d3 力图（{@link GraphCanvas}）；
 *  - 和弦图 / 重叠矩阵：群成员重合的两张图（{@link OverlapChord} / {@link OverlapMatrix}），
 *    二者共用 {@link buildOverlapModel} 的同一份重合数据。
 *
 * 下方控制条按「力图 / 重合图」两套设置切换。
 */
import { ProfileChatShortcutContext } from '../../lib/chatNavigation';
import { activateProfile } from '../../lib/profileClick';
import type { ProfilePoint } from '../../lib/profileCardMotion';
import { profileTargetUser } from '../../lib/profileNavigation';
import { NumericText } from '../NumericText';
import { EmptyState } from '../EmptyState';
import { createPortal } from 'react-dom';
import {
  type KeyboardEvent,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { z } from 'zod/v3';
import { SnapshotContext, usePageState } from '../PageSnapshots.shared';
import { pageValue } from '../../lib/pageSnapshots';
import {
  Check,
  CheckCheck,
  ChevronDown,
  ChevronLeft,
  Crosshair,
  LayoutGrid,
  RefreshCw,
  Search,
  Table2,
  UserRound,
  Users,
  Waypoints,
  X,
  SearchX,
} from 'lucide-react';
import { useGroupMemberRefresh } from '../../hooks/useGroupMemberRefresh';
import { useRelationGraphData } from './useRelationGraphData';
import { createGraphNodeSource } from './graphNodeCountPreview';
import { GRAPH_REPULSION } from './graphLayout';
import { GraphCanvas, type GraphCanvasHandle, type GraphNodeCountControl } from './GraphCanvas';
import { GraphSearch } from './GraphSearch';
import { OverlayLayer } from '../OverlayLayer';
import { WindowedList } from '../WindowedList';
import { useMultiSelection } from '../../hooks/useMultiSelection';
import { ConversationDirectoryContext } from '../../lib/conversationDirectory';
import { useRenderDocument } from '../../lib/renderDocument';
import { filterByName } from '../../lib/nameSearch';
import { GroupProfileDialog } from '../../im-template/template/profilePanes';
import { sharedGroupConversation } from '../ark/groupShareCard';
import { groupAvatar } from './graphModel';
import { useRelationGraphModel } from './useRelationGraphModel';
import { graphEdgeCount } from './types';
import { AvatarPicture } from '../AvatarPicture';
import { RelationHome } from './RelationHome';
import { OverlapChord } from './OverlapChord';
import { OverlapMatrix } from './OverlapMatrix';
import { OverlapPairCard, type OverlapPairSelection } from './OverlapPairCard';
import type {
  GraphMode,
  GraphSettings,
  GroupFilterMode,
  OverlapDirection,
  RawGroup,
  RawNode,
} from './types';
import './relationGraph.css';
import { FormRange } from '../FormRange';
import { TaskProgressBar } from '../tasks/TaskProgressBar';

function MemberRefreshProgress({ task, busy, control }: ReturnType<typeof useGroupMemberRefresh>) {
  if (!task) return null;
  const { progress } = task;
  const groups = progress.lanes?.groups ?? progress;
  const rebuilding = progress.status === 'running' && progress.phase === '重新计算群交集';
  const pending = progress.status === 'running' || progress.status === 'paused';
  const labels = {
    running: rebuilding ? '正在重新计算群交集' : (task.statusLabel ?? '正在更新群成员'),
    paused: task.statusLabel ?? '更新已暂停',
    completed: '群交集已更新',
    cancelled: '已取消更新',
    failed: '更新未全部完成',
  };
  return (
    <div className="weq-group-refresh-progress" aria-label="群成员更新进度">
      <div role="status">
        {labels[progress.status]}
        {groups.total > 0 && (
          <NumericText>{` · 已处理 ${groups.done}/${groups.total} 个群${groups.failed ? `，${groups.failed} 个失败` : ''}`}</NumericText>
        )}
      </div>
      {pending && (
        <TaskProgressBar
          value={rebuilding || !groups.total ? undefined : (groups.done / groups.total) * 100}
          status={progress.status}
          label="群成员更新进度"
        />
      )}
      {task.actions?.length ? (
        <div className="weq-group-refresh-actions">
          {task.actions?.map((action) => (
            <button
              type="button"
              className="weq-set-btn"
              key={action.id}
              disabled={busy}
              onClick={() => void control(action.id)}
            >
              {action.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

const MODE_OPTIONS: Array<{ value: GraphMode; label: string; icon: JSX.Element }> = [
  { value: 'people', label: '群友圈子', icon: <UserRound size={13} /> },
  { value: 'groups', label: '群聊网络', icon: <Users size={13} /> },
  { value: 'chord', label: '和弦', icon: <Waypoints size={13} /> },
  { value: 'matrix', label: '重叠矩阵', icon: <Table2 size={13} /> },
];

const GROUP_FILTER_MODE_OPTIONS: Array<{ value: GroupFilterMode; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'whitelist', label: '白名单' },
  { value: 'blacklist', label: '黑名单' },
];

const COMMON_THRESHOLD_RANGES: Record<
  'people' | 'groups',
  { min: number; max: number; label: string }
> = {
  people: { min: 2, max: 10, label: '共同群阈值' },
  groups: { min: 5, max: 30, label: '共同成员阈值' },
};

const DEFAULT_SETTINGS: GraphSettings = {
  mode: 'people',
  nodeLimit: 99, // 含「我」默认显示 100 个节点。
  minCommon: 2,
  friendsOnly: false,
  intimacySize: true,
  groupLevelSize: false,
  groupFilterMode: 'all',
  groupFilter: [],
  overlapGroupLimit: 30,
  overlapThreshold: 3,
  overlapDirection: 'large',
  overlapSort: 'overlap',
  showAvatars: true,
  showValues: true,
};
const settingsSchema = z.object({
  mode: z.enum(['people', 'groups', 'chord', 'matrix']),
  nodeLimit: pageValue.number,
  minCommon: pageValue.number,
  friendsOnly: pageValue.boolean,
  intimacySize: pageValue.boolean,
  groupLevelSize: pageValue.boolean,
  groupFilterMode: z.enum(['all', 'whitelist', 'blacklist']),
  groupFilter: pageValue.strings,
  overlapGroupLimit: pageValue.number,
  overlapThreshold: pageValue.number,
  overlapDirection: z.enum(['large', 'small']),
  overlapSort: z.enum(['overlap', 'size', 'name']),
  showAvatars: pageValue.boolean,
  showValues: pageValue.boolean,
});
const GROUP_REPULSION_MAX = 1200;
const repulsionSchema = z.number().int().min(GRAPH_REPULSION.min);
const peopleRepulsionSchema = repulsionSchema.max(GRAPH_REPULSION.max);
const groupRepulsionSchema = repulsionSchema.max(GROUP_REPULSION_MAX);

// 群聊网络用平方曲线保留完整受力范围，低档更细；页面快照仍保存实际系数。
function groupRepulsionFromPercent(percent: number) {
  const { min, max } = GRAPH_REPULSION;
  const fraction = (percent - min) / (max - min);
  return Math.round(min + (GROUP_REPULSION_MAX - min) * fraction ** 2);
}

function groupRepulsionToPercent(strength: number) {
  const { min, max, step } = GRAPH_REPULSION;
  const fraction = Math.sqrt((strength - min) / (GROUP_REPULSION_MAX - min));
  return min + Math.round((fraction * (max - min)) / step) * step;
}

const pairSchema = z
  .object({
    a: z.string(),
    b: z.string(),
    weight: pageValue.number,
    ratio: pageValue.number,
  })
  .nullable();

const isOverlapMode = (mode: GraphMode): mode is 'chord' | 'matrix' =>
  mode === 'chord' || mode === 'matrix';

/** 联系人主区域的关系图谱，首次进入后才计算图。 */
export function RelationGraphView({
  onOpenMember,
}: {
  /** 点共同成员时交给应用层打开标准资料卡（MemberProfileCard）。 */
  onOpenMember?: (
    member: RawNode,
    anchor: { x: number; y: number },
    group?: { code: string; name: string },
  ) => void;
} = {}) {
  const [entered, setEntered] = usePageState('entered', false, pageValue.boolean);
  const [settings, setSettings] = usePageState<GraphSettings>(
    'settings',
    DEFAULT_SETTINGS,
    settingsSchema,
  );
  const [showPeopleHoverSummary, setShowPeopleHoverSummary] = usePageState(
    'people-hover-summary',
    true,
    pageValue.boolean,
  );
  const [showGroupHoverSummary, setShowGroupHoverSummary] = usePageState(
    'group-hover-summary',
    true,
    pageValue.boolean,
  );
  const [peopleRepulsion, setPeopleRepulsion] = usePageState(
    'people-repulsion',
    GRAPH_REPULSION.defaultValue,
    peopleRepulsionSchema,
  );
  const [groupRepulsion, setGroupRepulsion] = usePageState(
    'group-repulsion',
    groupRepulsionFromPercent(GRAPH_REPULSION.defaultValue),
    groupRepulsionSchema,
  );
  const [repulsionPreview, setRepulsionPreview] = useState<number | null>(null);
  const [selectedId, setSelectedId] = usePageState('selected-node', null, pageValue.optionalString);
  const [groupCard, setGroupCard] = useState<{
    code: string;
    trigger: ProfilePoint['trigger'];
  } | null>(null);
  const groupCardId = groupCard?.code ?? null;
  const groupAnchorRef = useRef<HTMLSpanElement | null>(null);
  const canvasRef = useRef<GraphCanvasHandle>(null);
  const directory = useContext(ConversationDirectoryContext);
  const chatShortcut = useContext(ProfileChatShortcutContext);
  const document = useRenderDocument();
  const memberRefresh = useGroupMemberRefresh();
  const { refresh, refreshing, ready, binding } = memberRefresh;
  const refreshDetails = <MemberRefreshProgress {...memberRefresh} />;
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pair, setPair] = usePageState<OverlapPairSelection | null>(
    'selected-pair',
    null,
    pairSchema,
  );
  const cacheScope = useContext(SnapshotContext)?.data;

  const {
    stats,
    scanning,
    data,
    loading,
    retry: retryData,
  } = useRelationGraphData(binding, ready, entered);

  const {
    model,
    preparing,
    error: graphError,
    retry,
  } = useRelationGraphModel(entered ? data : undefined, settings, cacheScope);
  const nodeCountControl = useRef<GraphNodeCountControl>(null);
  const previewStat = useRef<HTMLSpanElement>(null);
  const settledStat = useRef<HTMLSpanElement>(null);
  const showPreviewCount = useCallback((count: number | null) => {
    if (!previewStat.current || !settledStat.current) return;
    if (count !== null) {
      const label = `${count} 节点 · 预览`;
      if (previewStat.current.textContent !== label) previewStat.current.textContent = label;
    }
    const previewVisible = count !== null;
    if (previewStat.current.hidden === previewVisible) {
      previewStat.current.hidden = !previewVisible;
      settledStat.current.hidden = previewVisible;
    }
  }, []);
  const {
    mode: nodeMode,
    groupFilterMode,
    groupFilter,
    friendsOnly,
    intimacySize,
    groupLevelSize,
    minCommon,
  } = settings;
  const previewNodeAt = useMemo(
    () =>
      entered && data && !isOverlapMode(nodeMode)
        ? createGraphNodeSource(data, {
            mode: nodeMode,
            groupFilterMode,
            groupFilter,
            friendsOnly,
            intimacySize,
            groupLevelSize,
            minCommon,
          })
        : undefined,
    [
      data,
      entered,
      nodeMode,
      groupFilterMode,
      groupFilter,
      friendsOnly,
      intimacySize,
      groupLevelSize,
      minCommon,
    ],
  );
  const graph = model?.graph;
  const overlap = model?.overlap;

  useEffect(() => {
    if (!pair || !overlap) return;
    const visible = new Set(overlap.groups.map((group) => group.code));
    if (!visible.has(pair.a) || !visible.has(pair.b)) setPair(null);
  }, [overlap, pair, setPair]);
  const selectedGroup = data?.groups.find((group) => group.code === groupCardId);
  const knownGroup = directory?.real?.find(
    (conversation) => conversation.type === 'group' && conversation.id === groupCardId,
  );
  const groupConversation =
    knownGroup?.type === 'group'
      ? knownGroup
      : selectedGroup
        ? sharedGroupConversation({
            code: selectedGroup.code,
            name: selectedGroup.name,
            avatar: groupAvatar(selectedGroup.code),
          })
        : undefined;
  const groupOptions = data?.groups ?? [];

  function patch(next: Partial<GraphSettings>) {
    if (next.mode && next.mode !== settings.mode) {
      setSelectedId(null);
      setGroupCard(null);
      setPair(null);
      setRepulsionPreview(null);
      if (!isOverlapMode(settings.mode) && !isOverlapMode(next.mode)) {
        next = {
          ...next,
          minCommon: scaleCommonThreshold(
            settings.minCommon,
            COMMON_THRESHOLD_RANGES[settings.mode],
            COMMON_THRESHOLD_RANGES[next.mode],
          ),
        };
      }
    }
    setSettings((current) => ({ ...current, ...next }));
  }

  if (!entered) {
    return (
      <section className="weq-graph-embed weq-graph-embed-home">
        <RelationHome
          stats={stats}
          loading={scanning}
          refreshing={refreshing}
          refreshReady={ready}
          refreshDetails={refreshDetails}
          onEnter={() => setEntered(true)}
          onRefresh={refresh}
        />
      </section>
    );
  }

  const overlapMode = isOverlapMode(settings.mode);
  const mode = settings.mode;
  const repulsion = mode === 'groups' ? groupRepulsion : peopleRepulsion;
  const repulsionPercent = mode === 'groups' ? groupRepulsionToPercent(repulsion) : repulsion;
  const showHoverSummary = mode === 'groups' ? showGroupHoverSummary : showPeopleHoverSummary;
  const commonRange = overlapMode ? null : COMMON_THRESHOLD_RANGES[mode];
  const availableNodeCount = graph?.availableNodeCount ?? 0;
  // 页面快照保存群友或群聊的上限，滑块显示含「我」的节点总数。
  const maxNodes = graph ? availableNodeCount + 1 : 0;
  const filterActive = settings.groupFilterMode !== 'all';

  return (
    <section className="weq-graph-embed">
      <div className="weq-graph-stage">
        <div className="weq-graph-overlay">
          <div className="weq-graph-overlay-bar">
            <button
              className="weq-graph-icon-btn"
              type="button"
              onClick={() => setEntered(false)}
              title="回到群交集首页"
            >
              <ChevronLeft size={15} />
            </button>
            <Segmented
              value={settings.mode}
              onChange={(next) => patch({ mode: next as GraphMode })}
              options={MODE_OPTIONS}
            />
            <button
              className="weq-graph-icon-btn weq-graph-refresh"
              type="button"
              onClick={refresh}
              disabled={!ready}
              aria-busy={refreshing}
              title="更新全部群成员并重新计算"
            >
              <RefreshCw size={15} className={refreshing ? 'weq-spin' : ''} />
            </button>
          </div>
          <span className="weq-graph-overlay-stat">
            <span ref={previewStat} className="weq-number weq-number-inherit" hidden />
            <span ref={settledStat}>
              {overlapMode && overlap ? (
                <NumericText>{`${overlap.groups.length} 个群 · ${overlap.totalPeople} 位群友 · ${overlap.pairs.filter((item) => item.weight > 0).length} 对群有交集`}</NumericText>
              ) : preparing ? (
                <span role="status">
                  {mode === 'groups' ? '正在生成群聊网络…' : '正在生成群友圈子…'}
                </span>
              ) : graph ? (
                <NumericText>{`${graph.nodes.length} 节点 · ${graphEdgeCount(graph)} 连线 · ${graph.communityCount} 圈子`}</NumericText>
              ) : (
                '暂无数据'
              )}
            </span>
          </span>
          {refreshDetails}
        </div>

        {loading ? (
          <div className="weq-graph-state">
            <div className="weq-graph-spinner" />
            <span>{stats ? '正在读取群交集图谱…' : '正在扫描群成员、统计交集…'}</span>
          </div>
        ) : !data ? (
          <div className="weq-graph-state">
            <Crosshair size={26} />
            <span>没能读到群交集数据。</span>
            <button
              type="button"
              className="weq-graph-icon-btn"
              onClick={() => void retryData()}
              title="重试读取群交集"
              aria-label="重试读取群交集"
            >
              <RefreshCw size={15} />
            </button>
          </div>
        ) : graphError ? (
          <div className="weq-graph-state" role="alert">
            <span>
              {mode === 'groups' ? '群聊网络' : '群友圈子'}生成失败：{graphError}
            </span>
            <button
              type="button"
              className="weq-graph-icon-btn"
              onClick={retry}
              title="重试生成群友圈子"
              aria-label="重试生成群友圈子"
            >
              <RefreshCw size={15} />
            </button>
          </div>
        ) : preparing && !graph ? (
          <div className="weq-graph-state">
            <div className="weq-graph-spinner" />
          </div>
        ) : overlapMode && overlap ? (
          mode === 'chord' ? (
            <OverlapChord
              model={overlap}
              showAvatars={settings.showAvatars}
              direction={settings.overlapDirection}
              onOpenPair={setPair}
            />
          ) : (
            <OverlapMatrix
              model={overlap}
              showAvatars={settings.showAvatars}
              showValues={settings.showValues}
              direction={settings.overlapDirection}
              threshold={settings.overlapThreshold}
              onOpenPair={setPair}
            />
          )
        ) : availableNodeCount === 0 ? (
          <div className="weq-graph-state">
            <Crosshair size={26} />
            <span>当前条件下没有可显示的{mode === 'groups' ? '群聊' : '群友'}，试试调整过滤。</span>
          </div>
        ) : graph ? (
          <GraphCanvas
            ref={canvasRef}
            graph={graph}
            preparing={preparing}
            searchControl={
              mode === 'people' || mode === 'groups' ? (
                <GraphSearch
                  key={mode}
                  mode={mode}
                  nodes={graph.nodes}
                  onLocate={(node) => {
                    setGroupCard(null);
                    setSelectedId(null);
                    canvasRef.current?.focusNode(node);
                  }}
                />
              ) : null
            }
            nodeCountControl={nodeCountControl}
            onPreviewCount={showPreviewCount}
            repulsion={repulsionPreview ?? repulsion}
            previewNodeAt={previewNodeAt}
            layout={model?.layout}
            deferredAvatars={model?.deferredAvatars}
            takeWorker={model?.takeWorker}
            showHoverSummary={showHoverSummary}
            selectedId={selectedId}
            onSelect={(node, anchor, event) => {
              const show = () => {
                setSelectedId(node && node.kind !== 'self' ? node.id : null);
                setGroupCard(null);
                if (node?.kind === 'person') {
                  onOpenMember?.(
                    data.nodes.find((person) => person.uid === node.id) ?? {
                      uid: node.id,
                      uin: node.uin ?? '',
                      nick: node.label,
                      card: '',
                      groupCount: node.groupCount ?? 0,
                      groupCodes: [],
                      intimacy: node.intimacy ?? 0,
                      isFriend: Boolean(node.isFriend),
                    },
                    anchor,
                  );
                } else if (node?.kind === 'group' && groupAnchorRef.current) {
                  groupAnchorRef.current.style.left = `${anchor.x}px`;
                  groupAnchorRef.current.style.top = `${anchor.y}px`;
                  setGroupCard({ code: node.code, trigger: anchor.trigger });
                }
              };
              const user =
                node?.kind === 'person'
                  ? profileTargetUser({ identity: node.id, uin: node.uin, name: node.label })
                  : null;
              const openChat =
                user && onOpenMember
                  ? chatShortcut?.({ kind: 'direct', user })
                  : node?.kind === 'group'
                    ? chatShortcut?.({
                        kind: 'group',
                        conversation: sharedGroupConversation({
                          code: node.code,
                          name: node.label,
                          avatar: groupAvatar(node.code),
                        }),
                      })
                    : undefined;
              activateProfile(event, show, {
                landscape:
                  openChat?.landscape &&
                  (() => {
                    setGroupCard(null);
                    openChat.landscape?.();
                  }),
                portrait: openChat?.portrait,
              });
            }}
          />
        ) : null}

        {createPortal(
          <span
            ref={groupAnchorRef}
            aria-hidden="true"
            style={{ position: 'fixed', pointerEvents: 'none' }}
          />,
          document.body,
        )}
        {groupConversation ? (
          <GroupProfileDialog
            key={groupCardId}
            conversation={groupConversation}
            anchor={groupAnchorRef.current}
            profileTrigger={groupCard?.trigger}
            detailsKnown={Boolean(knownGroup)}
            onClose={() => setGroupCard(null)}
          />
        ) : null}

        {overlapMode && pair && data ? (
          <OverlapPairCard
            selection={pair}
            data={data}
            onClose={() => setPair(null)}
            onOpenMember={(node, anchor, group) => onOpenMember?.(node, anchor, group)}
          />
        ) : null}
      </div>

      <div className={`weq-graph-controls${overlapMode ? ' is-overlap' : ''}`}>
        {overlapMode && overlap ? (
          <>
            <div className="weq-graph-col weq-graph-col-sliders">
              <RangeControl
                value={settings.overlapGroupLimit}
                min={6}
                max={Math.max(6, Math.min(80, data?.groups.length || 30))}
                step={2}
                onCommit={(value) => patch({ overlapGroupLimit: value })}
                label="参与计算的群数"
              />
              <RangeControl
                value={settings.overlapThreshold}
                min={settings.overlapDirection === 'small' ? 0 : 1}
                max={Math.max(2, Math.min(60, overlap.maxWeight))}
                step={1}
                onCommit={(value) => patch({ overlapThreshold: value })}
                label={settings.overlapDirection === 'small' ? '最多共同成员' : '最少共同成员'}
                unit={settings.overlapDirection === 'small' ? '≤' : '≥'}
              />
            </div>

            <div className="weq-graph-col">
              <span className="weq-graph-col-label">看哪种重叠</span>
              <Segmented
                small
                value={settings.overlapDirection}
                onChange={(direction) => patch({ overlapDirection: direction as OverlapDirection })}
                options={[
                  {
                    value: 'large',
                    label: '大重叠',
                    title: '只看共同成员达到阈值的群对，找出同一批人常在的群',
                  },
                  {
                    value: 'small',
                    label: '小重叠',
                    title: '只看共同成员不超过阈值的群对（含 0 人重合），找出彼此几乎没交集的群',
                  },
                ]}
              />
              <Toggle
                label="显示群头像"
                checked={settings.showAvatars}
                onChange={(value) => patch({ showAvatars: value })}
              />
              <Toggle
                label="格子里写人数"
                checked={settings.showValues}
                onChange={(value) => patch({ showValues: value })}
              />
            </div>

            <div className="weq-graph-col weq-graph-col-filter">
              <span className="weq-graph-col-label">
                <LayoutGrid size={13} />
                排序与过滤
              </span>
              <Segmented
                small
                value={settings.overlapSort}
                onChange={(sort) => patch({ overlapSort: sort as GraphSettings['overlapSort'] })}
                options={[
                  { value: 'overlap', label: '重合总量' },
                  { value: 'size', label: '群规模' },
                  { value: 'name', label: '群名' },
                ]}
              />
              <Segmented
                small
                value={settings.groupFilterMode}
                onChange={(next) => patch({ groupFilterMode: next as GroupFilterMode })}
                options={GROUP_FILTER_MODE_OPTIONS}
              />
              <GroupFilterButton
                active={filterActive}
                count={settings.groupFilter.length}
                onClick={() => setPickerOpen(true)}
                disabled={groupOptions.length === 0}
              />
            </div>
          </>
        ) : (
          <>
            <div className="weq-graph-col weq-graph-col-sliders">
              <span className="weq-graph-col-label">范围</span>
              <RangeControl
                key={mode}
                value={settings.nodeLimit + 1}
                min={graph ? 1 : 0}
                max={maxNodes}
                squareRoot
                onPreview={(value) => nodeCountControl.current?.preview(value)}
                onCommit={(value) => {
                  const save = () => {
                    setSettings((current) =>
                      current.nodeLimit === value - 1
                        ? current
                        : { ...current, nodeLimit: value - 1 },
                    );
                  };
                  if (nodeCountControl.current) nodeCountControl.current.commit(value, save);
                  else save();
                }}
                label="节点数量"
              />
              {commonRange ? (
                <RangeControl
                  value={settings.minCommon}
                  min={commonRange.min}
                  max={commonRange.max}
                  step={1}
                  onCommit={(value) => patch({ minCommon: value })}
                  label={commonRange.label}
                  unit="≥"
                />
              ) : null}
            </div>

            <div className="weq-graph-col">
              <span className="weq-graph-col-label">显示与权重</span>
              <RangeControl
                key={mode}
                value={repulsionPercent}
                min={GRAPH_REPULSION.min}
                max={GRAPH_REPULSION.max}
                step={GRAPH_REPULSION.step}
                disabled={!graph || graph.nodes.length < 2}
                onPreview={(value) =>
                  setRepulsionPreview(mode === 'groups' ? groupRepulsionFromPercent(value) : value)
                }
                onCommit={(value) => {
                  if (mode === 'groups') setGroupRepulsion(groupRepulsionFromPercent(value));
                  else setPeopleRepulsion(value);
                  setRepulsionPreview(null);
                }}
                label="斥力强度"
                suffix="%"
              />
              <Toggle
                label="悬停显示简介"
                checked={showHoverSummary}
                onChange={mode === 'groups' ? setShowGroupHoverSummary : setShowPeopleHoverSummary}
              />
              {mode === 'people' ? (
                <Toggle
                  label="亲密度决定大小"
                  checked={settings.intimacySize}
                  onChange={(value) => patch({ intimacySize: value })}
                />
              ) : (
                <Toggle
                  label="等级决定大小"
                  checked={settings.groupLevelSize}
                  onChange={(value) => patch({ groupLevelSize: value })}
                />
              )}
            </div>

            <div className="weq-graph-col weq-graph-col-filter">
              <span className="weq-graph-col-label">
                <LayoutGrid size={13} />
                筛选
              </span>
              {mode === 'people' ? (
                <Toggle
                  label="仅显示好友"
                  checked={settings.friendsOnly}
                  onChange={(value) => patch({ friendsOnly: value })}
                />
              ) : null}
              <Segmented
                small
                value={settings.groupFilterMode}
                onChange={(next) => patch({ groupFilterMode: next as GroupFilterMode })}
                options={GROUP_FILTER_MODE_OPTIONS}
              />
              <GroupFilterButton
                active={filterActive}
                count={settings.groupFilter.length}
                onClick={() => setPickerOpen(true)}
                disabled={groupOptions.length === 0}
              />
            </div>
          </>
        )}
      </div>

      {pickerOpen ? (
        <GroupPickerModal
          groups={groupOptions}
          mode={settings.groupFilterMode}
          value={settings.groupFilter}
          onClose={() => setPickerOpen(false)}
          onConfirm={(codes) => {
            patch(
              codes.length === 0
                ? { groupFilterMode: 'all', groupFilter: [] }
                : {
                    groupFilterMode:
                      settings.groupFilterMode === 'all' ? 'whitelist' : settings.groupFilterMode,
                    groupFilter: codes,
                  },
            );
            setPickerOpen(false);
          }}
        />
      ) : null}
    </section>
  );
}

function GroupFilterButton({ active, count, onClick, disabled }) {
  return (
    <button className="weq-graph-pick-btn" type="button" disabled={disabled} onClick={onClick}>
      <span>{active ? '选择群聊' : '全部群聊参与计算'}</span>
      {active ? (
        <span className="weq-graph-pick-count">
          <span className="weq-number weq-number-inherit">{count}</span>
        </span>
      ) : null}
      <ChevronDown size={13} className="weq-graph-pick-caret" />
    </button>
  );
}

/**
 * Lightbox group picker for the white/black-list — draft selection lives here
 * and only commits to the graph on 确认. Modelled on the contacts detail card /
 * create-group modal (scrim + escape-to-close + searchable checklist).
 */
function GroupPickerModal({ groups, mode, value, onClose, onConfirm }) {
  const [draft, setDraft] = useState<Set<string>>(() => new Set(value));
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const filtered = useMemo(
    () =>
      filterByName<RawGroup>(
        groups,
        query,
        (group) => [group.name, group.remark],
        (group, needle) => group.code.includes(needle),
        query === deferredQuery,
      ),
    [groups, query, deferredQuery],
  );

  const allSelected = filtered.length > 0 && filtered.every((group) => draft.has(group.code));

  const ids = useMemo(() => filtered.map((group) => group.code), [filtered]);
  const multi = useMultiSelection({
    ids,
    selected: draft,
    onChange: setDraft,
    onExit: onClose,
  });

  function toggleAll() {
    setDraft((current) => {
      const next = new Set(current);
      if (allSelected) {
        for (const group of filtered) next.delete(group.code);
      } else {
        for (const group of filtered) next.add(group.code);
      }
      return next;
    });
  }

  const title = mode === 'blacklist' ? '选择要排除的群' : '选择要统计的群';

  return (
    <OverlayLayer className="modal-scrim weq-graph-modal-scrim" onClose={onClose}>
      <section className="weq-grouppick" role="dialog" aria-modal="true" {...multi.rootProps}>
        <header className="weq-grouppick-head">
          <div>
            <strong>{title}</strong>
            <span>
              {mode === 'blacklist' ? '黑名单' : '白名单'} · 共{' '}
              {<span className="weq-number weq-number-inherit">{groups.length}</span>} 个群
            </span>
          </div>
        </header>

        <div className="weq-grouppick-search">
          <Search size={16} />
          <input
            autoFocus
            placeholder="搜索群名称或群号"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query ? (
            <button type="button" title="清空" onClick={() => setQuery('')}>
              <X size={15} />
            </button>
          ) : null}
        </div>

        <button className="weq-grouppick-all" type="button" onClick={toggleAll}>
          <CheckCheck size={15} />
          {allSelected ? '取消全选' : '全选'}
          <span>{<span className="weq-number weq-number-inherit">{filtered.length}</span>} 个</span>
        </button>

        {filtered.length === 0 ? (
          <div className="weq-grouppick-list">
            <EmptyState variant="inline" icon={<SearchX />} title="没有匹配的群聊" />
          </div>
        ) : (
          <WindowedList
            items={filtered}
            rowHeight={52}
            height={480}
            itemKey={(group) => group.code}
            className="weq-grouppick-list"
            resetKey={query}
            scrollToKey={multi.focusRequest?.id}
            scrollRevision={multi.focusRequest?.revision}
            renderItem={(group) => {
              const checked = draft.has(group.code);
              const avatar = groupAvatar(group.code);
              return (
                <button
                  type="button"
                  className={`weq-grouppick-row${checked ? ' is-on' : ''}`}
                  aria-pressed={checked}
                  {...multi.itemProps(group.code)}
                >
                  <AvatarPicture className="weq-grouppick-avatar" src={avatar} group />
                  <span className="weq-grouppick-meta">
                    <strong title={group.name}>{group.name || group.code}</strong>
                    <small>
                      命中{' '}
                      <span className="weq-number weq-number-inherit">{group.sharedCount}</span> 位
                      · <span className="weq-number weq-number-inherit">{group.memberCount}</span>{' '}
                      人
                    </small>
                  </span>
                  <span className="weq-grouppick-check">
                    {checked ? <Check size={14} /> : null}
                  </span>
                </button>
              );
            }}
          />
        )}

        <footer className="weq-grouppick-foot">
          <span>
            已选 <span className="weq-number weq-number-inherit">{draft.size}</span> 个
          </span>
          <div>
            <button className="weq-grouppick-btn" type="button" onClick={onClose}>
              取消
            </button>
            <button
              className="weq-grouppick-btn is-primary"
              data-weq-dialog-confirm
              type="button"
              onClick={() => onConfirm(Array.from(draft))}
            >
              确认
            </button>
          </div>
        </footer>
      </section>
    </OverlayLayer>
  );
}

/**
 * Slider with a local "live" value (so the thumb follows the cursor smoothly)
 * and a debounced commit so dragging does not rebuild the graph on every move.
 */
function RangeControl({
  value,
  min,
  max,
  step = 1,
  squareRoot = false,
  disabled = false,
  onCommit,
  onPreview,
  label,
  unit,
  suffix,
}: {
  value: number;
  min: number;
  max: number;
  step?: number;
  squareRoot?: boolean;
  disabled?: boolean;
  onCommit: (value: number) => void;
  onPreview?: (value: number) => void;
  label: string;
  unit?: string;
  suffix?: string;
}) {
  const [local, setLocal] = useState(value);
  const pending = useRef<number | null>(null);
  const pointer = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (pointer.current === null && pending.current === null) setLocal(value);
  }, [value, min, max]);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  function commit() {
    if (timer.current) clearTimeout(timer.current);
    const next = pending.current;
    pending.current = null;
    if (next !== null && (onPreview || next !== value)) onCommit(clampNumber(next, min, max));
  }

  function endDrag(pointerId?: number) {
    if (pointer.current === null || (pointerId !== undefined && pointer.current !== pointerId))
      return;
    pointer.current = null;
    commit();
  }

  function change(next: number) {
    const clamped = clampNumber(next, min, max);
    setLocal(clamped);
    if (timer.current) clearTimeout(timer.current);
    pending.current = clamped;
    onPreview?.(clamped);
    if (pointer.current === null) timer.current = setTimeout(commit, 140);
  }

  const clampedLocal = clampNumber(local, min, max);
  const span = max - min;
  const useSquareRootScale = squareRoot && span > 0;

  function stepNodeCount(event: KeyboardEvent<HTMLInputElement>) {
    // Arrow keys adjust the node count directly, independent of slider scaling.
    const { key } = event;
    if (key === 'ArrowUp' || key === 'ArrowRight') {
      event.preventDefault();
      change(clampedLocal + 1);
    } else if (key === 'ArrowDown' || key === 'ArrowLeft') {
      event.preventDefault();
      change(clampedLocal - 1);
    }
  }

  return (
    <label className="weq-graph-slider">
      <span className="weq-graph-slider-top">
        <span className="weq-graph-slider-label">{label}</span>
        <span className="weq-graph-slider-value">
          {unit ? `${unit} ` : ''}
          <span className="weq-number weq-number-inherit">
            {squareRoot ? `${clampedLocal} / ${max}` : clampedLocal}
            {suffix}
          </span>
        </span>
      </span>
      <FormRange
        className="weq-graph-range"
        min={useSquareRootScale ? 0 : min}
        max={useSquareRootScale ? 1 : max}
        step={useSquareRootScale ? 'any' : step}
        value={useSquareRootScale ? Math.sqrt((clampedLocal - min) / span) : clampedLocal}
        disabled={disabled || (squareRoot && span <= 0)}
        aria-label={squareRoot || suffix ? label : undefined}
        aria-valuetext={
          squareRoot
            ? `${clampedLocal} 个节点，最多 ${max} 个`
            : suffix
              ? `${clampedLocal}${suffix}`
              : undefined
        }
        onKeyDown={useSquareRootScale ? stepNodeCount : undefined}
        onPointerDown={
          onPreview
            ? (event) => {
                if (event.isPrimary && event.button === 0) pointer.current = event.pointerId;
              }
            : undefined
        }
        onPointerUp={onPreview ? (event) => endDrag(event.pointerId) : undefined}
        onPointerCancel={onPreview ? (event) => endDrag(event.pointerId) : undefined}
        onLostPointerCapture={onPreview ? (event) => endDrag(event.pointerId) : undefined}
        onBlur={() => {
          pointer.current = null;
          commit();
        }}
        onChange={(event) => {
          const position = event.currentTarget.valueAsNumber;
          change(useSquareRootScale ? Math.round(min + span * position ** 2) : position);
        }}
      />
    </label>
  );
}

function scaleCommonThreshold(
  value: number,
  from: { min: number; max: number },
  to: { min: number; max: number },
) {
  const pct = (value - from.min) / Math.max(1, from.max - from.min);
  const scaled = to.min + pct * (to.max - to.min);
  return Math.round(Math.min(Math.max(scaled, to.min), to.max));
}

function clampNumber(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

function Segmented({ value, onChange, options, small }) {
  return (
    <div className={`weq-graph-seg${small ? ' is-small' : ''}`}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          className={option.value === value ? 'is-active' : ''}
          onClick={() => onChange(option.value)}
          title={option.title ?? option.label}
        >
          {option.icon}
          {option.label}
        </button>
      ))}
    </div>
  );
}

function Toggle({ label, checked, onChange }) {
  return (
    <button
      type="button"
      className={`weq-graph-toggle${checked ? ' is-on' : ''}`}
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
    >
      <span>{label}</span>
      <span className="weq-graph-toggle-track">
        <span className="weq-graph-toggle-knob" />
      </span>
    </button>
  );
}
