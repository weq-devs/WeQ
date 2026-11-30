/**
 * 会话设置窗格 —— 在会话头部设置按钮附近原位打开。
 *
 * 紧凑窗格保留左侧分类导航与右侧内容。
 *   • 防撤回：就地设置本会话的保护。保护范围写操作是乐观的
 *     （服务层落配置后立刻返回期望状态），点击即生效，不需要 QQ 在线。防撤回处于
 *     「关闭」时，打开这里的「保护此会话」会自动把启用范围切到「按会话勾选」。
 *   • 群关键词（仅群聊）：把 GroupKeywordEditor 那套关键词 + 成员范围编辑器**内嵌**
 *     在这一页里直接编辑，不再另开灯箱。编辑器自己防抖落盘，关窗即保存。
 *
 * 消息提醒在本会话内单独设置，全局通知方式在「通用 → 通知与提醒」。
 */

import { conversationDisplayKey } from '@weq/service/client-preferences';
import { useContext, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import {
  accountBinding,
  patchAccountRecords,
  useShowHistoricalNames,
} from '../lib/clientPreferences';
import {
  Bell,
  BellRing,
  BrainCircuit,
  MessageSquareText,
  Palette,
  Settings2,
  ShieldCheck,
  UsersRound,
} from 'lucide-react';
import { trpc } from '../trpc/client';
import { useDialog } from './Dialog.shared';
import { Card, Row, Toggle } from './settings/controls';
import { GroupKeywordEditor, type KeywordMember } from './GroupKeywordEditor';
import { ConversationSettingsFrame } from './ConversationSettingsFrame';
import { QQConversationControls } from './QQConversationControls';
import { ConversationNotificationSettings } from './ConversationNotificationSettings';
import { ConversationDressSettings } from './ConversationDressSettings';
import type {
  ConversationSettingsRequest,
  ConversationSettingsSection,
} from '../lib/conversationSettingsNavigation';
import {
  NotificationSourceContext,
  notificationContent,
  notificationSource,
  restoreNotificationSource,
} from '../lib/notificationNavigation.shared';
import '../styles/conversation-settings.css';
import {
  antiRecallRuntimeState,
  antiRecallStateLabels,
  antiRecallRestartLabel,
} from '../../../shared/anti_recall_status';
import { useAntiRecallRuntime } from '../lib/antiRecallStatus';

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function ConversationSettingsDialog({
  kind,
  conv,
  title,
  members = [],
  onClose,
  onReopen,
  anchor,
  notificationState,
  initialSection,
  initialDressSlot,
}: {
  /** 与后端 AntiRecallKind 对齐（数据线单独一张表，不能并到私聊）。 */
  kind: 'c2c' | 'group' | 'dataline';
  /** 会话 key：私聊 / 数据线 = uid，群聊 = 群号。 */
  conv: string;
  /** 显示用名称。 */
  title: string;
  /** 群成员（仅群聊的关键词用）。 */
  members?: KeywordMember[];
  onClose: () => void;
  onReopen?: (section: ConversationSettingsSection) => void;
  anchor?: HTMLElement;
  notificationState?: { muted: boolean; groupAssistant: boolean };
  initialSection?: ConversationSettingsRequest['initialSection'];
  initialDressSlot?: ConversationSettingsRequest['initialDressSlot'];
}): ReactElement {
  const showError = useDialog((s) => s.showError);
  const utils = trpc.useUtils();
  const source = useRef(accountBinding());
  const [section, setSection] = useState<ConversationSettingsSection>(
    initialSection === 'notifications'
      ? initialSection
      : kind === 'dataline'
        ? 'antirecall'
        : (initialSection ?? 'qq'),
  );
  /** 关键词编辑器的保存状态 —— 由内嵌的 editor 外抛（灯箱那套同一份实现）。 */
  const [checkingProtection, setCheckingProtection] = useState(false);
  const verification = useRef(0);
  const mounted = useRef(true);
  const inheritedSource = useContext(NotificationSourceContext);
  const notificationOrigin = useMemo(() => {
    if (onReopen)
      return restoreNotificationSource(section, (previousSection) => {
        if (mounted.current) setSection(previousSection);
        else onReopen(previousSection);
      });
    if (section === 'group-management')
      return notificationSource({ kind: 'group', id: conv, section: 'management' });
    return inheritedSource;
  }, [conv, section, onReopen, inheritedSource]);

  const status = trpc.account.antiRecall.getStatus.useQuery(undefined, {
    refetchOnWindowFocus: false,
    refetchOnMount: 'always',
  });
  useAntiRecallRuntime('account', status.data, section === 'antirecall');
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      verification.current++;
    };
  }, []);

  const setScope = trpc.account.antiRecall.setScope.useMutation();
  const setTargets = trpc.account.antiRecall.setTargets.useMutation();
  const setConversationNotify = trpc.account.antiRecall.setConversationNotify.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.account.antiRecall.getStatus.invalidate(),
        utils.settings.antiRecall.getStatus.invalidate(),
      ]);
    },
  });
  const busy = setScope.isLoading || setTargets.isLoading;

  // 意图感知：全局状态（同 key 共享缓存）+ 单会话覆盖写。
  const intentStatus = trpc.account.intentSense.getStatus.useQuery(undefined, {
    refetchOnWindowFocus: false,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const setIntentOverride = trpc.account.intentSense.setConversationOverride.useMutation();
  const intentKind = kind === 'group' ? 'group' : 'c2c';
  const intentData = intentStatus.data;
  const intentOverride = intentData?.conversationOverrides?.[`${intentKind}:${conv}`];
  const intentEngineOk =
    intentData?.engine === 'local' ? !!intentData.localReady : !!intentData?.apiConfigured;

  const scope = status.data ? (status.data.enabled ? status.data.mode : 'off') : 'off';
  const enabled = scope !== 'off';
  const allProtected = scope === 'all';
  const targets = useMemo(() => status.data?.targets ?? [], [status.data?.targets]);
  const protectedHere =
    enabled && (allProtected || targets.some((t) => t.id === conv && t.kind === kind));
  const notifyHere = status.data?.notifyTargets.includes(`${kind}:${conv}`) ?? false;
  const readOnlyRules =
    status.data?.databaseReadOnly &&
    ((status.data.method ?? 'database') === 'database' || status.data.installed.length > 0);

  const groupKeywords = kind === 'group';
  const displayKey = kind === 'dataline' ? undefined : conversationDisplayKey(kind, conv);
  const showHistorical = useShowHistoricalNames(displayKey);
  const [savingHistorical, setSavingHistorical] = useState(false);

  async function toggleHistorical(next: boolean) {
    if (!displayKey) return;
    setSavingHistorical(true);
    try {
      await patchAccountRecords('conversationDisplay', { [displayKey]: next ? true : null });
    } catch (error) {
      showError('保存称呼显示设置失败', errMsg(error));
    } finally {
      setSavingHistorical(false);
    }
  }

  /** 写操作的返回值（期望状态）直接落进缓存：点击即生效，不转圈。 */
  function applyStatus(next: Awaited<ReturnType<typeof setTargets.mutateAsync>>): void {
    if (mounted.current) utils.account.antiRecall.getStatus.setData(undefined, next);
  }
  async function verifyProtection(): Promise<void> {
    if (!mounted.current) return;
    const request = ++verification.current;
    setCheckingProtection(true);
    try {
      await status.refetch();
    } finally {
      if (request === verification.current) setCheckingProtection(false);
    }
  }

  function protectionStatusText(): string {
    if (checkingProtection || (status.isFetching && !status.data)) return '正在核对保护状态…';
    if (status.error || !status.data) return '暂时无法读取防撤回状态';
    const state = antiRecallRuntimeState(status.data, { kind, selected: protectedHere });
    const text = state === 'off' ? '此会话未启用保护' : antiRecallStateLabels[state];
    const residual = state !== 'residual' && status.data.databaseRules?.byKind[kind] === 'residual';
    return [
      text,
      residual && antiRecallStateLabels.residual,
      status.data.restartSuggested && antiRecallRestartLabel,
    ]
      .filter(Boolean)
      .join('；');
  }

  async function onToggleRecallNotify(next: boolean): Promise<void> {
    try {
      await setConversationNotify.mutateAsync({ ...source.current, kind, id: conv, enabled: next });
    } catch (e) {
      if (mounted.current) showError('保存本会话撤回提醒失败', errMsg(e));
    }
  }

  async function onToggleProtect(next: boolean): Promise<void> {
    // 永久全选模式下每个会话都已受保护 —— 这里不改（也不允许单独排除）。
    if (allProtected) return;
    const rest = targets.filter((t) => !(t.id === conv && t.kind === kind));
    const updated = next ? [...rest, { kind, id: conv }] : rest;
    try {
      // 防撤回关闭时，打开某个会话等于选择「按会话勾选」。
      if (next && scope === 'off') {
        await setTargets.mutateAsync({ targets: updated, ...source.current });
        applyStatus(await setScope.mutateAsync({ scope: 'selected' }));
      } else {
        applyStatus(await setTargets.mutateAsync({ targets: updated, ...source.current }));
      }
    } catch (e) {
      void status.refetch();
      showError(next ? '开启失败' : '关闭失败', errMsg(e));
    } finally {
      await verifyProtection();
    }
  }

  /** 覆盖语义：关 = override false；开 = 清除覆盖（跟随全局）。 */
  async function onToggleIntent(next: boolean): Promise<void> {
    try {
      const updated = await setIntentOverride.mutateAsync({
        ...source.current,
        kind: intentKind,
        id: conv,
        enabled: next ? null : false,
      });
      // 返回值直接写共享缓存：点击即生效。
      if (mounted.current) utils.account.intentSense.getStatus.setData(undefined, updated);
    } catch (e) {
      void intentStatus.refetch();
      showError('意图感知设置失败', errMsg(e));
    }
  }

  return notificationContent(
    notificationOrigin,
    <ConversationSettingsFrame<ConversationSettingsSection>
      title="会话设置"
      subtitle={title}
      anchor={anchor}
      onClose={onClose}
      value={section}
      onValueChange={setSection}
      sectionDescription={
        section === 'dress'
          ? '当前会话在 WeQ 中的背景和挂件'
          : section === 'group-management' || section === 'notifications'
            ? undefined
            : section === 'qq'
              ? kind === 'group'
                ? '置顶、消息接收与本群身份'
                : '置顶、免打扰与特别关心'
              : section === 'intentsense'
                ? '本会话的消息意图与互动画像'
                : section === 'keyword'
                  ? '命中即提醒；每个词可单独限定发言人'
                  : '保留对方撤回的消息'
      }
      sections={[
        ...(kind !== 'dataline'
          ? [{ id: 'qq' as const, label: '会话偏好', icon: <Settings2 size={16} /> }]
          : [{ id: 'antirecall' as const, label: '防撤回', icon: <ShieldCheck size={16} /> }]),
        { id: 'notifications', label: '消息提醒', icon: <Bell size={16} /> },
        ...(kind === 'group'
          ? [{ id: 'group-management' as const, label: '群管理', icon: <UsersRound size={16} /> }]
          : []),
        ...(kind !== 'dataline'
          ? [{ id: 'dress' as const, label: '装扮', icon: <Palette size={16} /> }]
          : []),
        ...(kind !== 'dataline'
          ? [{ id: 'antirecall' as const, label: '防撤回', icon: <ShieldCheck size={16} /> }]
          : []),
        ...(kind !== 'dataline'
          ? [{ id: 'intentsense' as const, label: '意图感知', icon: <BrainCircuit size={16} /> }]
          : []),
        ...(groupKeywords
          ? [{ id: 'keyword' as const, label: '群关键词', icon: <BellRing size={16} /> }]
          : []),
      ]}
    >
      {section === 'notifications' ? (
        <ConversationNotificationSettings
          key={`${kind}:${conv}`}
          kind={kind}
          conv={conv}
          notificationState={notificationState}
          onClose={onClose}
          recall={{
            checked: notifyHere,
            protectedHere: enabled && protectedHere,
            disabled: setConversationNotify.isLoading || !status.data || Boolean(status.error),
            onChange: onToggleRecallNotify,
          }}
        />
      ) : section === 'dress' && kind !== 'dataline' ? (
        <div className="weq-cvs-body-scroll">
          <ConversationDressSettings
            kind={kind}
            conv={conv}
            title={title}
            initialSlot={initialDressSlot}
          />
        </div>
      ) : (section === 'qq' || section === 'group-management') && kind !== 'dataline' ? (
        <div className="weq-cvs-body-scroll">
          {displayKey && section === 'qq' ? (
            <Card title="消息显示" icon={<MessageSquareText size={15} strokeWidth={1.9} />}>
              <Row
                label="显示当时称呼"
                desc={
                  kind === 'group'
                    ? '优先显示消息里保存的群内称呼或昵称。没有保存时，显示当前称呼。'
                    : '在保存了昵称的消息上显示当时昵称。引用和聊天记录也优先使用当时昵称。'
                }
                control={
                  <Toggle
                    label="显示当时称呼"
                    checked={showHistorical}
                    disabled={savingHistorical}
                    onChange={(next) => void toggleHistorical(next)}
                  />
                }
              />
            </Card>
          ) : null}
          <QQConversationControls
            key={`${kind}:${conv}:${section}`}
            kind={kind}
            conv={conv}
            title={title}
            section={section === 'group-management' ? 'group-management' : 'conversation'}
          />
        </div>
      ) : section === 'intentsense' ? (
        <div className="weq-cvs-body-scroll">
          <Card title="本会话" icon={<BrainCircuit size={15} strokeWidth={1.9} />}>
            <Row
              label="跟随应用设置"
              desc={'本会话的启用选择'}
              control={
                <Toggle
                  checked={intentOverride !== false}
                  disabled={
                    intentStatus.isLoading ||
                    !intentData ||
                    Boolean(intentStatus.error) ||
                    setIntentOverride.isLoading
                  }
                  onChange={(next) => void onToggleIntent(next)}
                  label="本会话意图感知跟随应用设置"
                />
              }
            />
            <Row
              label="实际生效状态"
              control={
                <span className="weq-set-row-status" role="status">
                  {intentStatus.error
                    ? '读取失败，重新打开此窗格可重试。'
                    : !intentData
                      ? '正在读取…'
                      : intentOverride === false
                        ? '已在此会话关闭'
                        : !intentData.enabled
                          ? '未生效：应用意图感知已关闭'
                          : !intentEngineOk
                            ? '未生效：引擎未就绪'
                            : '已在此会话生效'}
                </span>
              }
            />
          </Card>
        </div>
      ) : groupKeywords && section === 'keyword' ? (
        <div className="weq-cvs-body-scroll">
          <GroupKeywordEditor groupId={conv} members={members} />
        </div>
      ) : (
        <div className="weq-cvs-body-scroll">
          <Card title="保护此会话" icon={<ShieldCheck size={15} strokeWidth={1.9} />}>
            {!enabled ? (
              <p className="weq-set-note">
                防撤回当前为「关闭」。打开下面的开关会自动切到「按会话勾选」并保护此会话。
              </p>
            ) : null}
            <Row
              label="保护此会话"
              desc={
                allProtected
                  ? '当前保护范围为「全部会话」。'
                  : '对方撤回时，消息会原样保留在你的本地记录里。'
              }
              control={
                <Toggle
                  checked={protectedHere}
                  disabled={
                    busy ||
                    status.isLoading ||
                    Boolean(status.error) ||
                    allProtected ||
                    readOnlyRules ||
                    status.data?.offlineSnapshot
                  }
                  onChange={(next) => void onToggleProtect(next)}
                  label="保护此会话"
                />
              }
            />
            <Row
              label="实际保护状态"
              control={
                <span className="weq-set-row-status" role="status">
                  {protectionStatusText()}
                </span>
              }
            />
          </Card>
        </div>
      )}
    </ConversationSettingsFrame>,
  );
}
