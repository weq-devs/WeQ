/**
 * 顶层视图切换 + 全局弹窗宿主。
 *
 * 当前只有首页和主界面两个活动视图，使用 zustand 保存当前视图。
 * `DialogHost` 常驻挂载，承载全局错误/确认弹窗（替代原生 alert/confirm）。
 */

import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  type ReactElement,
  type ReactNode,
} from 'react';
import { useViewState } from './state/view';
import { ClientStateSync } from './components/ClientStateSync';
import {
  effectiveDisplaySettings,
  preferenceValue,
  useClientPreferences,
} from './lib/clientPreferences';
import './styles/client-sync.css';
import { BootstrapView } from './views/BootstrapView';
import { SettingsDialog } from './components/lazyWorkspaces';
import { DialogHost } from './components/Dialog';
import { ClientDocumentPreview } from './components/ClientDocumentPreview';
import { AccountSwitchRequestHost } from './components/AccountSwitchRequestHost';
import { RemoteRequests } from './components/RemoteRequests';
import { RemoteDataCacheDialog } from './components/RemoteDataCacheDialog';
import { HoverTooltip } from './components/HoverTooltip';
import { ToastHost } from './components/Toast';
import { AnnouncementCenter } from './components/AnnouncementCenter';
import { AppUpdateNotifications } from './components/AppUpdateNotifications';
import { useToast } from './components/Toast.shared';
import { NotificationClickBridge } from './components/NotificationClickBridge';
import { DbRepairWindowHost } from './components/DbRepairWindow';
import { CaptureWindowHost } from './components/CaptureWindow';
import { LogPerformanceWindowHost } from './components/LogPerformanceWindow';
import { DatabaseBrowserWindowHost } from './components/DatabaseBrowserWindow';
import { WelcomeDialog } from './components/WelcomeDialog';
import { JoinGroupDialog } from './components/JoinGroupDialog';
import { CloseConfirmDialog } from './components/CloseConfirmDialog';
import { RestrictedModeHost } from './components/RestrictedMode';
import { DesktopOnly } from './lib/target';
import { IS_WEB } from './lib/target.shared';
import { WebNotifications } from './components/WebNotifications';
import { WebConnectionStatus } from './components/WebConnectionStatus';
import { MediaPreviewHost } from './components/mediaPreviewStore';
import { RedBagDetailHost } from './components/RedBagDetailDialog';
import { RedBagQrcodeHost } from './components/RedBagQrcodeDialog';
import { MarketFaceLightbox } from './components/MarketFaceLightbox';
import { AppLockOverlay } from './components/AppLockOverlay';
import {
  TextMarkdownContext,
  LinkPreviewContext,
  DEFAULT_LINK_PREVIEW_DISPLAY,
  MsgDecorationEnabledContext,
} from './state/messageAppearance';
import { SelfBubbleContext, SelfPendantContext } from './hooks/useSelfPendant';
import { ActiveWidgetProvider } from './hooks/useActiveWidget';
import { CdnContext, setPreferCdnFlag } from './lib/cdn';
import {
  remoteDressImageAvailable,
  remoteImageAvailable,
  setPreferRemoteImage,
} from './lib/remoteImage';
import { useRemoteClient } from './lib/remoteClient';
import { useRemoteImagePreference } from './lib/remoteWebStartup';
import { useDataSaver } from './lib/dataSaver';
import { ChatQqShowEnabledContext, resetChatQqShowCache } from './lib/chatQqShow';
import { WarmupSplash } from './components/WarmupSplash';
import { WorkspaceStartupLoading } from './components/WorkspaceStartupLoading';
import { trpc } from './trpc/client';
import { dressUrl } from './lib/resourceUrl';
import { setWindowLayout } from './lib/windowLayout';
import { ensureThemeInitialized } from './state/theme';
import { usePrivacyStore } from './state/privacy';
import { useAccountSwitch } from './state/accountSwitch';
import {
  ShowMessageDateContext,
  ShowMessageSeqContext,
  ShowMessageTimeContext,
} from './components/MessageProvenance.shared';
import { ContentSelectionProvider } from './state/contentSelection';
import { ChatImageCacheProvider } from './components/ChatImageCacheProvider';
import { DEFAULT_CHAT_IMAGE_CACHE_MIB } from '@weq/service/chat-image-cache';
import { RendererRecoveryNotice } from './components/RendererRecoveryNotice';
import { RemoteStartupReporter } from './components/RemoteStartupReporter';
import { StartupProgressReporter } from './components/StartupProgressReporter';
import { loadMainWorkspace } from './lib/mainWorkspaceLoader';

const MainView = lazy(loadMainWorkspace);

/**
 * 把两个「气泡渲染」开关广播给所有消息气泡：纯文本 Markdown、链接预览卡片。
 *
 * 查询只在这一层做一次——QqMessageContent 每条消息一个实例，让它们各自 useQuery 会挂
 * 几百个订阅。必须包住 ForwardWindowHost（转发窗口里的气泡同样
 * 复用 QqMessageContent）。加载偏好期间先按默认值显示原文。
 */
function TextMarkdownProvider({
  children,
  cacheScope,
}: {
  children: ReactNode;
  cacheScope: string;
}): ReactElement {
  useClientPreferences((state) => state.tick);
  const query = trpc.bootstrap.getSettings.useQuery(undefined, {
    refetchOnWindowFocus: false,
    staleTime: 60_000,
  });
  const settings = { ...query, data: query.data && effectiveDisplaySettings(query.data) };
  const bubble = settings.data?.showMessageBubble ?? settings.data?.showMsgDecoration ?? true;
  const font = settings.data?.showMessageFont ?? settings.data?.showMsgDecoration ?? true;
  const widget = settings.data?.showAvatarPendant ?? true;
  const messageDecoration = useMemo(() => ({ bubble, font, widget }), [bubble, font, widget]);
  useLayoutEffect(() => {
    resetChatQqShowCache();
  }, [cacheScope, settings.data?.qqShowCacheMinutes]);
  useEffect(() => {
    if (settings.data?.toastDurations)
      useToast.getState().setDurations(settings.data.toastDurations);
  }, [settings.data?.toastDurations]);
  return (
    <TextMarkdownContext.Provider value={settings.data?.renderTextMarkdown ?? false}>
      <LinkPreviewContext.Provider
        value={settings.data?.linkPreview ?? DEFAULT_LINK_PREVIEW_DISPLAY}
      >
        <ChatQqShowEnabledContext.Provider value={settings.data?.showChatQqShow ?? true}>
          <MsgDecorationEnabledContext.Provider value={messageDecoration}>
            <ShowMessageSeqContext.Provider value={settings.data?.showMessageSeq ?? false}>
              <ShowMessageDateContext.Provider value={settings.data?.showMessageDate ?? false}>
                <ShowMessageTimeContext.Provider value={settings.data?.showMessageTime ?? false}>
                  <ChatImageCacheProvider
                    scope={cacheScope}
                    budgetMiB={settings.data?.chatImageCacheMiB ?? DEFAULT_CHAT_IMAGE_CACHE_MIB}
                  >
                    {children}
                  </ChatImageCacheProvider>
                </ShowMessageTimeContext.Provider>
              </ShowMessageDateContext.Provider>
            </ShowMessageSeqContext.Provider>
          </MsgDecorationEnabledContext.Provider>
        </ChatQqShowEnabledContext.Provider>
      </LinkPreviewContext.Provider>
    </TextMarkdownContext.Provider>
  );
}

/**
 * 广播自己的静态头像挂件与待发送气泡的账号配置。每条消息不能各自订阅。
 *
 * `accountOpen` 为假时不查 getHomeDress：那个 procedure 要求已打开账号，在首页
 * （bootstrap 视图）调用会抛错。
 */
function SelfPendantProvider({
  accountOpen,
  children,
}: {
  accountOpen: boolean;
  children: ReactNode;
}): ReactElement {
  useClientPreferences((state) => state.tick);
  const settings = trpc.bootstrap.getSettings.useQuery(undefined, {
    refetchOnWindowFocus: false,
    staleTime: 60_000,
  });
  const dress = trpc.account.getHomeDress.useQuery(undefined, {
    enabled: accountOpen,
    refetchOnWindowFocus: false,
    staleTime: 60_000,
  });
  const enabled = preferenceValue('showAvatarPendant', settings.data?.showAvatarPendant ?? true);
  const url = enabled ? dressUrl(dress.data?.widgetUrl ?? '') : '';
  return (
    <SelfBubbleContext.Provider value={dress.data?.bubbleId ?? 0}>
      <SelfPendantContext.Provider value={url}>{children}</SelfPendantContext.Provider>
    </SelfBubbleContext.Provider>
  );
}

/**
 * 把「优先使用 CDN」广播出去：开关本身 + 拼 CDN 直链要用的 rkey。
 *
 * 理由同上——每条图片/视频气泡一个实例，不能各自订阅。rkey 约一小时过期，所以开着时
 * 定期重拉；关着时连查都不查（rkey 只有这一处消费）。`getAccountConfig` 要求已打开
 * 账号，首页调用会抛错，故用 accountOpen 闸住。
 *
 * 还要把开关镜像到 lib/cdn 的模块变量：头像那条路径是纯函数 `cachedAvatarUrl`，被十
 * 几处非组件代码直接调用，拿不到 context。
 */
function CdnProvider({
  accountOpen,
  children,
}: {
  accountOpen: boolean;
  children: ReactNode;
}): ReactElement {
  const settings = trpc.bootstrap.getSettings.useQuery(undefined, {
    refetchOnWindowFocus: false,
    staleTime: 60_000,
  });
  const remote = useRemoteClient();
  const preferRemoteCdn = useRemoteImagePreference(settings.data?.preferRemoteCdn);
  const limited = useDataSaver((state) => state.enabled);
  const desktopCdn = !remote && Boolean(settings.data?.preferCdn);
  const remoteCdn = remote && !limited && preferRemoteCdn && remoteImageAvailable();
  const remoteDress = remote && preferRemoteCdn && remoteDressImageAvailable();
  // 同步镜像（而不是放 effect）：子树在本次 render 里就会读它，effect 要等提交后才跑，
  // 那一帧的头像会先按旧值拼一遍 URL。赋值幂等，StrictMode 重复渲染也无副作用。
  setPreferCdnFlag(desktopCdn);
  setPreferRemoteImage(remoteCdn);
  const config = trpc.account.getAccountConfig.useQuery(undefined, {
    enabled: accountOpen && desktopCdn,
    refetchOnWindowFocus: false,
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
  });
  const imageRkeys = trpc.account.getImageDownloadRkeys.useQuery(undefined, {
    enabled: accountOpen && remoteCdn,
    refetchOnWindowFocus: false,
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
  });

  const state = useMemo(
    () => ({
      enabled: remoteCdn || desktopCdn,
      remote,
      remoteDress,
      rkeys: remote ? (imageRkeys.data ?? []) : (config.data?.rkeys ?? []),
    }),
    [remoteCdn, desktopCdn, remote, remoteDress, imageRkeys.data, config.data?.rkeys],
  );
  return <CdnContext.Provider value={state}>{children}</CdnContext.Provider>;
}

function closeBootstrapSettingsWindow() {
  window.electron?.ipcRenderer.send('bootstrap-settings:close');
}

export function BootstrapSettingsWindow(): ReactElement {
  return (
    <main className="weq-bootstrap-settings weq-web-shell flex h-screen">
      <ClientStateSync />
      <SettingsDialog open beforeLogin nativeWindow onClose={closeBootstrapSettingsWindow} />
      <DialogHost />
      <ToastHost />
      <HoverTooltip />
      <ClientDocumentPreview />
      <DbRepairWindowHost />
      <CaptureWindowHost />
      <LogPerformanceWindowHost />
      <DatabaseBrowserWindowHost />
      <RestrictedModeHost />
    </main>
  );
}

export default function App(): ReactElement {
  useEffect(() => {
    ensureThemeInitialized();
    // 隐私模式先用最近共享快照回填，随后异步校准，不等待查询才显示正文。
    usePrivacyStore.getState().hydrate();
  }, []);

  if (!IS_WEB && new URLSearchParams(window.location.search).has('bootstrap-settings'))
    return <BootstrapSettingsWindow />;
  return <WorkspaceApp />;
}

function WorkspaceApp(): ReactElement {
  const view = useViewState((s) => s.view);
  const openedUin = useViewState((s) => s.openedUin);
  const homeStage = useViewState((s) => s.homeStage);
  const switching = useAccountSwitch((s) => s.active);
  const switchHint = useAccountSwitch((s) => s.hint);
  const switchProgress = useAccountSwitch((s) => s.progress);

  useEffect(() => {
    // 启动探测期间可能正在接回原窗口中的账号，不能先缩成首页尺寸。
    if (view === 'main' || homeStage !== 'booting')
      setWindowLayout(view === 'main' ? 'chat' : 'home');
  }, [view, homeStage]);

  // Key MainView by openedUin so account switches (without going through
  // bootstrap) force a remount — drops the old onDbChanged subscription and
  // rebinds against the new account.
  //
  // 切号过渡期间整棵 MainView 都不挂载，换成载入页：既盖住「空白头像 + 默认
  // 昵称」的粗糙首屏，也避免 openedUin 短暂变 null 时白挂载一次（那次的查询
  // 全打在已关闭的账号上）。
  const workspace = (
    <CdnProvider accountOpen={view === 'main' && !switching}>
      <ClientStateSync />
      <TextMarkdownProvider cacheScope={view === 'main' && !switching ? (openedUin ?? '') : ''}>
        <SelfPendantProvider accountOpen={view === 'main' && !switching}>
          {/* 生效挂件与自己的静态挂件同层级广播,也必须盖住转发窗口。 */}
          <ActiveWidgetProvider accountOpen={view === 'main' && !switching}>
            {switching ? (
              <main className="weq-home-shell h-screen overflow-hidden font-sans text-[#142235]">
                <WarmupSplash progress={switchProgress} hint={switchHint} />
              </main>
            ) : view === 'bootstrap' ? (
              <BootstrapView />
            ) : (
              <ContentSelectionProvider key={openedUin ?? ''}>
                <Suspense fallback={<WorkspaceStartupLoading />}>
                  <MainView />
                </Suspense>
              </ContentSelectionProvider>
            )}
            {!switching && (view === 'main' || homeStage !== 'booting') ? (
              <WelcomeDialog beforeAccount={view !== 'main'} />
            ) : null}
            {/* 「加入交流群」引导 —— 与上面是接力关系：欢迎框确认后才轮到它，
                自身决定是否显示（见 JoinGroupDialog 的判据）。 */}
            {view === 'main' ? <JoinGroupDialog /> : null}
            <RemoteDataCacheDialog />
            <DialogHost />
            <ClientDocumentPreview />
            <RemoteStartupReporter />
            <StartupProgressReporter />
            <AccountSwitchRequestHost />
            <RemoteRequests />
            <ToastHost />
            <AppUpdateNotifications />
            <NotificationClickBridge />
            <RendererRecoveryNotice ready={view === 'bootstrap' && homeStage !== 'booting'} />
            {IS_WEB && <WebConnectionStatus />}
            {view === 'main' && <WebNotifications />}
            <HoverTooltip />
            <DbRepairWindowHost />
            <CaptureWindowHost />
            <LogPerformanceWindowHost />
            <DatabaseBrowserWindowHost />
            <DesktopOnly>
              <CloseConfirmDialog />
            </DesktopOnly>
            <RestrictedModeHost />
            <DesktopOnly>
              <AppLockOverlay />
            </DesktopOnly>
            <MediaPreviewHost />
            <RedBagDetailHost />
            <RedBagQrcodeHost />
            <MarketFaceLightbox />
          </ActiveWidgetProvider>
        </SelfPendantProvider>
      </TextMarkdownProvider>
    </CdnProvider>
  );
  return (
    <AnnouncementCenter
      active={view === 'main' || homeStage !== 'booting'}
      canOpenUpdateSettings={!IS_WEB && !switching && view === 'main'}
    >
      {workspace}
    </AnnouncementCenter>
  );
}
