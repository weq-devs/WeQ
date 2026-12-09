import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isWebTransportError,
  webConnectionInterruptedNotice,
} from '../src/renderer/src/lib/webTransportError';
import { RemoteWorkspacePendingError } from '../src/renderer/src/lib/remoteWorkspaceCheck';
import { useWebConnection } from '../src/renderer/src/state/webConnection';
import { CurrentTaskList } from '../src/renderer/src/components/tasks/CurrentTaskList';
import { RestrictedModeHost } from '../src/renderer/src/components/RestrictedMode';
import { useRestrictedMode } from '../src/renderer/src/state/restrictedMode';
import { useViewState } from '../src/renderer/src/state/view';
import { useToast } from '../src/renderer/src/components/Toast.shared';

vi.mock('../src/renderer/src/lib/target', () => ({ IS_MAC: false, IS_WEB: true }));
vi.mock('../src/renderer/src/lib/target.shared', () => ({ IS_MAC: false, IS_WEB: true }));

const fixture = vi.hoisted(() => ({
  roamingError: null as unknown,
  flashError: null as unknown,
  backgroundError: null as unknown,
  backgroundData: undefined as
    | undefined
    | Array<{
        id: string;
        kind: 'update';
        name: string;
        status: 'running';
        createdAt: number;
        updatedAt: number;
      }>,
  archiveError: null as unknown,
  accessError: null as unknown,
  accessData: {
    qqOnline: true,
    attachEnabled: true,
    hasA2: true,
    hasD2: true,
    hasD2Key: true,
    hasGuid: true,
  },
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      onOnlineCredentialsReady: {
        subscribe: () => ({ unsubscribe: vi.fn() }),
      },
    },
    taskArchive: {
      change: { mutate: vi.fn() },
      resume: { mutate: vi.fn() },
      remove: { mutate: vi.fn() },
    },
  },
  trpc: {
    useUtils: () => ({
      account: {
        getGroupAlbumAccessState: { invalidate: vi.fn(async () => {}) },
        listExportTasks: { invalidate: vi.fn(async () => {}) },
        getExportOutputReceipt: { invalidate: vi.fn(async () => {}) },
        roamingBackfill: { list: { invalidate: vi.fn(async () => {}) } },
        flashListDownloadTasks: { invalidate: vi.fn(async () => {}) },
      },
      bootstrap: {
        listAccounts: { invalidate: vi.fn(async () => {}) },
        listAccountConfigs: { invalidate: vi.fn(async () => {}) },
        describeInstall: { invalidate: vi.fn(async () => {}) },
      },
      taskArchive: {
        summaries: {
          getData: vi.fn(),
          setData: vi.fn(),
          invalidate: vi.fn(async () => {}),
        },
      },
    }),
    account: {
      getAccountConfig: {
        useQuery: () => ({ data: { uin: '10001', configId: 'cfg-1' }, error: null }),
      },
      roamingBackfill: {
        list: {
          useQuery: () => ({ data: undefined, error: fixture.roamingError, isLoading: false }),
        },
      },
      flashListDownloadTasks: {
        useQuery: () => ({ data: undefined, error: fixture.flashError, isLoading: false }),
      },
      getGroupAlbumAccessState: {
        useQuery: () => ({
          data: fixture.accessData,
          isError: Boolean(fixture.accessError),
          error: fixture.accessError,
          dataUpdatedAt: 1,
          errorUpdatedAt: fixture.accessError ? 2 : 0,
          refetch: vi.fn(async () => ({})),
        }),
      },
    },
    backgroundTasks: {
      list: {
        useQuery: () => ({
          data: fixture.backgroundData,
          error: fixture.backgroundError,
          isLoading: false,
          refetch: vi.fn(async () => ({})),
        }),
      },
    },
    taskArchive: {
      summaries: {
        useQuery: () => ({
          data: undefined,
          error: fixture.archiveError,
          isLoading: false,
        }),
      },
    },
    bootstrap: {
      getSettings: {
        useQuery: () => ({
          data: { autoAttachQq: true, qqStatusIndicatorEnabled: true },
          isLoading: false,
        }),
      },
      sipEnabled: { useQuery: () => ({ data: false }) },
      qqDebugCopyStatus: { useQuery: () => ({ data: undefined }) },
      getQqProcessState: { useQuery: () => ({ data: undefined, isError: false }) },
      probeOnline: { useQuery: () => ({ data: { count: 1 }, isError: false, error: null }) },
      qqDataAccess: {
        useQuery: () => ({
          data: { status: 'readable', applicationPath: '', issues: [] },
          isError: false,
          error: null,
        }),
      },
      signerStatus: { useQuery: () => ({ data: undefined }) },
    },
  },
}));

vi.mock('../src/renderer/src/hooks/useQqProxyStatus', () => ({
  useQqProxyStatus: () => ({
    current: undefined,
    needsAttention: false,
    waiting: false,
    isError: false,
    refetch: vi.fn(),
  }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

beforeEach(() => {
  useWebConnection.setState({
    status: 'connected',
    connectedBefore: true,
    recovery: 0,
    foregroundRevision: 0,
  });
  useRestrictedMode.setState({
    reasons: [],
    reasonSource: '',
    requests: [],
    open: false,
    settingsSection: 'online',
    enteringSince: null,
    enteringManually: false,
  });
  useToast.setState({ toasts: [], leaving: [], seq: 0 });
  useViewState.setState({ view: 'main', openedUin: '10001' });
  fixture.roamingError = null;
  fixture.flashError = null;
  fixture.backgroundError = null;
  fixture.backgroundData = undefined;
  fixture.archiveError = null;
  fixture.accessError = null;
});

afterEach(() => {
  delete window.weqRemoteConnection;
});

describe('isWebTransportError', () => {
  it('识别 WebKit/网关传输层错误，不吞掉桌面端或服务端业务错误', () => {
    expect(isWebTransportError(new TypeError('Load failed'), true)).toBe(true);
    expect(isWebTransportError(new TypeError('Failed to fetch'), true)).toBe(true);
    expect(isWebTransportError(new RemoteWorkspacePendingError('pending'), true)).toBe(true);
    expect(
      isWebTransportError(
        { message: 'Unexpected token W', meta: { response: { status: 502 } } },
        true,
      ),
    ).toBe(true);
    expect(isWebTransportError(new TypeError('Load failed'), false)).toBe(false);
    expect(
      isWebTransportError(
        { message: '数据库读取失败', data: { code: 'INTERNAL_SERVER_ERROR' } },
        true,
      ),
    ).toBe(false);
  });

  it('按手机网络断开与电脑断连给出不同提示文案', () => {
    expect(webConnectionInterruptedNotice()).toContain('与电脑的连接暂时中断');
    window.weqRemoteConnection = { state: 'network' };
    expect(webConnectionInterruptedNotice()).toContain('手机网络已断开');
  });
});

describe('Web 传输层中断时的任务页与受限态表现', () => {
  it('断连时已有任务保持静默不刷 5 条 Load failed，空列表给出单条连接提示，业务错误照常显示', () => {
    const loadFailed = new TypeError('Load failed');
    fixture.roamingError = loadFailed;
    fixture.flashError = { message: 'Unexpected token W', meta: { response: { status: 502 } } };
    fixture.backgroundError = loadFailed;
    fixture.backgroundData = [
      {
        id: 'update-2.8.3',
        kind: 'update',
        name: '下载 WeQ 更新',
        status: 'running',
        createdAt: 1,
        updatedAt: 2,
      },
    ];
    fixture.archiveError = loadFailed;

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(CurrentTaskList, {
            exports: [],
            exportError: loadFailed.message,
            exportErrorCause: loadFailed,
            cleanupBinding: { expectedAccountUin: '10001', expectedAccountConfigId: 'cfg-1' },
            renderExport: () => null,
          }),
        ),
      );
      const notices = [...host.querySelectorAll('.weq-current-tasks-notice')].map(
        (node) => node.textContent,
      );
      expect(notices).toEqual([]);
      expect(host.textContent).not.toContain('Load failed');
      expect(host.textContent).toContain('下载 WeQ 更新');

      // 列表为空且断连时不误显示「暂无任务」，只给一条连接中断提示。
      fixture.backgroundData = undefined;
      act(() =>
        root.render(
          h(CurrentTaskList, {
            exports: [],
            exportError: loadFailed.message,
            exportErrorCause: loadFailed,
            cleanupBinding: { expectedAccountUin: '10001', expectedAccountConfigId: 'cfg-1' },
            renderExport: () => null,
          }),
        ),
      );
      const emptyNotices = [...host.querySelectorAll('.weq-current-tasks-notice')].map(
        (node) => node.textContent,
      );
      expect(emptyNotices).toEqual([
        '与电脑的连接暂时中断，任务状态暂未刷新，连接恢复后会自动更新。',
      ]);
      expect(host.textContent).not.toContain('暂无任务');

      // 混入真实服务端业务错误时仍单独显示，不被连接提示吞掉。
      fixture.flashError = { message: '闪传索引损坏', data: { code: 'INTERNAL_SERVER_ERROR' } };
      act(() =>
        root.render(
          h(CurrentTaskList, {
            exports: [],
            exportError: loadFailed.message,
            exportErrorCause: loadFailed,
            cleanupBinding: { expectedAccountUin: '10001', expectedAccountConfigId: 'cfg-1' },
            renderExport: () => null,
          }),
        ),
      );
      const mixed = [...host.querySelectorAll('.weq-current-tasks-notice')].map(
        (node) => node.textContent,
      );
      expect(mixed).toEqual([
        '闪传任务读取失败：闪传索引损坏',
        '与电脑的连接暂时中断，任务状态暂未刷新，连接恢复后会自动更新。',
      ]);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('宿主传输层中断不误报 QQ 在线能力受限，服务端真实检查失败仍正常提示', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      // 先确认在线能力正常，触发 fullModeSeen。
      act(() => root.render(h(RestrictedModeHost)));
      expect(useRestrictedMode.getState().reasons).toEqual([]);

      // 客户端到宿主的传输层 Load failed 不应误报「状态检查失败」横幅。
      fixture.accessError = new TypeError('Load failed');
      act(() => root.render(h(RestrictedModeHost)));
      expect(useRestrictedMode.getState().reasons).toEqual([]);
      expect(useToast.getState().toasts).toHaveLength(0);

      // 宿主返回真实业务检查失败时照常提示。
      fixture.accessError = { message: '检测异常', data: { code: 'INTERNAL_SERVER_ERROR' } };
      act(() => root.render(h(RestrictedModeHost)));
      expect(useRestrictedMode.getState().reasons).toEqual([
        expect.objectContaining({ code: 'checking', title: '状态检查失败' }),
      ]);
      expect(useToast.getState().toasts[0]).toMatchObject({
        title: 'QQ 在线能力受限',
        summary: '状态检查失败',
      });
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
