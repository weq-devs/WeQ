import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PageSnapshots } from '../../src/renderer/src/components/PageSnapshots';
import { SettingsDialog } from '../../src/renderer/src/components/SettingsDialog';
import { SettingsDialog as LazySettingsDialog } from '../../src/renderer/src/components/lazyWorkspaces';
import { DialogHost } from '../../src/renderer/src/components/Dialog';
import { WorkspacePages, WorkspaceContent } from '../../src/renderer/src/components/WorkspacePages';
import { useSettingsNavigation } from '../../src/renderer/src/hooks/useSettingsNavigation';
import { ensureThemeInitialized, useThemeStore } from '../../src/renderer/src/state/theme';
import { seedMobileSurfaceData } from './mobile-surfaces.stub';
import '../../src/renderer/src/styles/index.css';
import '../../src/renderer/src/styles/mobile-web.css';

ensureThemeInitialized();
seedMobileSurfaceData({
  'settingsReset.presetMatch': 'friendly',
  'settingsReset.previewPreset': {
    revision: 'preset-fixture',
    items: [
      {
        id: 'startup-page:startupPage',
        label: '启动时进入',
        scope: '全局',
        current: 'messages',
        defaultValue: 'home',
      },
    ],
  },
  'bootstrap.getOverviewStatistics': {
    runtime: { totalSeconds: 1_052_307, counting: true, startedAt: Date.UTC(2026, 10, 29) },
    messages: {
      received: 18426,
      sent: 2107,
      received24h: 286,
      sent24h: 32,
      lastReceivedAt: Date.now(),
    },
  },
  'bootstrap.getApiUsageSummary': {
    totalTokens: 1_286_200,
    recentTokens: 86_200,
    totalCalls: 400,
    recentCalls: 42,
    unknownCalls: 0,
    recentUnknownCalls: 0,
  },
  'bootstrap.getOverviewStatus': {
    capability: {
      mode: 'complete',
      source: 'live',
      onlineReady: true,
      proxyConnected: true,
      pending: null,
    },
    antiRecall: { method: 'database', scope: 'selected', selectedCount: 8, state: 'installed' },
    ai: {
      enabled: { replySuggestions: true, intentSense: false, interactionProfile: true },
      missing: null,
    },
    remote: { state: 'ready', pairedCount: 2, pendingCount: 0, lastSeenAt: Date.now() - 180000 },
    mcp: { state: 'listening', port: 8060 },
    onebot: { state: 'ready', runningCount: 2, connectionCount: 1, failedCount: 0 },
    enhancements: {
      known: true,
      installedCount: 3,
      packs: [
        { id: 'text', name: '本地文字识别', installed: true },
        { id: 'voice', name: '本地语音转写', installed: false },
        { id: 'intent', name: '本地意图与画像', installed: false },
        { id: 'dress', name: '装扮离线索引', installed: true },
        { id: 'market-emoji', name: '商城表情目录', installed: true },
      ],
      updateCount: 2,
      activeCount: 0,
      pausedCount: 0,
    },
    version: {
      version: '2.8.0',
      prerelease: false,
      latest: '2.9.0',
      state: 'available',
      progress: null,
    },
  },
});
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const launchedTools: string[] = [];
Object.assign(window, { settingsNavigationQa: { theme: useThemeStore, launchedTools } });
const SettingsEntry = location.search === '?default=1' ? LazySettingsDialog : SettingsDialog;

function Fixture() {
  const [view, setView] = useState('settings');
  const [open, setOpen] = useState(true);
  const [initialSection, setInitialSection] = useState(
    location.search === '?default=1'
      ? undefined
      : location.search === '?display=1'
        ? ('message-content' as const)
        : ('onebot' as const),
  );
  const navigation = useSettingsNavigation();
  return (
    <QueryClientProvider client={queryClient}>
      <PageSnapshots scope="settings-navigation-fixture">
        <WorkspacePages navigationKey={view}>
          <div
            className="weq-web-shell"
            style={{ height: '100dvh', display: 'flex', flexDirection: 'column' }}
          >
            <nav aria-label="测试导航">
              <button type="button" onClick={() => navigation.navigate(() => setView('messages'))}>
                消息
              </button>
              <button
                type="button"
                onClick={() => {
                  setInitialSection(undefined);
                  setOpen(true);
                }}
              >
                打开设置
              </button>
            </nav>
            <WorkspaceContent>
              <p>消息页面</p>
            </WorkspaceContent>
            {open && (
              <SettingsEntry
                open
                initialSection={initialSection}
                onClose={() => setOpen(false)}
                navigationGuard={navigation.guard}
                onOpenMaintenance={(tool) => launchedTools.push(tool)}
                onOpenRecalls={() => {}}
              />
            )}
          </div>
        </WorkspacePages>
        <DialogHost />
      </PageSnapshots>
    </QueryClientProvider>
  );
}
createRoot(document.getElementById('root')!).render(<Fixture />);
