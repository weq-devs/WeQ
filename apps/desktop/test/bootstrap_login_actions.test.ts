import { act, createElement as h, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AutoEnterTarget, KeyEvent } from '@weq/service';
import type { QqCapabilityMode } from '@weq/service/qq-capability-mode';
import { LoginPanel } from '../src/renderer/src/views/bootstrap/LoginPanel';
import { useDialog } from '../src/renderer/src/components/Dialog.shared';
import type { UiAccount } from '../src/renderer/src/views/bootstrap/types';

const f = vi.hoisted(() => ({
  test: vi.fn(),
  open: vi.fn(),
  openStatic: vi.fn(),
  setAuto: vi.fn(),
  clearAuto: vi.fn(),
  unsubscribe: vi.fn(),
  qr: vi.fn(),
  quick: vi.fn(),
  setCapability: vi.fn(),
  invalidate: vi.fn(),
  settings: { qqCapabilityMode: 'local' as QqCapabilityMode, startupReadOnly: false },
  event: (_event: KeyEvent) => {},
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      bootstrap: {
        getSettings: { invalidate: f.invalidate },
        getFullModeState: { invalidate: f.invalidate },
        getQqClientSyncStatus: { invalidate: f.invalidate },
      },
      account: { getGroupAlbumAccessState: { invalidate: f.invalidate } },
    }),
    bootstrap: {
      getSettings: { useQuery: () => ({ data: f.settings }) },
      setQqCapabilityMode: { useMutation: () => ({ mutateAsync: f.setCapability }) },
    },
  },
  client: {
    bootstrap: {
      testDatabaseKey: { mutate: f.test },
      openAccount: { mutate: f.open },
      openStaticAccount: { mutate: f.openStatic },
      setAutoEnter: { mutate: f.setAuto },
      clearAutoEnter: { mutate: f.clearAuto },
      qrLogin: {
        subscribe: (input: unknown, handlers: { onData(event: KeyEvent): void }) => {
          f.qr(input);
          f.event = handlers.onData;
          return { unsubscribe: f.unsubscribe };
        },
      },
      quickLogin: {
        subscribe: (_input: unknown, handlers: { onData(event: KeyEvent): void }) => {
          f.quick();
          f.event = handlers.onData;
          return { unsubscribe: f.unsubscribe };
        },
      },
    },
  },
}));
vi.mock('../src/renderer/src/views/bootstrap/QrDialog', () => ({
  QrDialog: ({
    qrUrl,
    qrImage,
    status,
    onClose,
  }: {
    qrUrl: string | null;
    qrImage?: string | null;
    status: string;
    onClose(): void;
  }) =>
    h(
      'div',
      { 'data-testid': 'qr-dialog' },
      h('span', { 'data-testid': 'qr-src' }, qrImage ? 'png' : qrUrl ? 'url' : 'none'),
      h('span', { 'data-testid': 'qr-status' }, status),
      h('button', { onClick: onClose }, '取消扫码'),
    ),
}));
const accounts: UiAccount[] = ['10001', '10002'].map((uin) => ({
  key: uin,
  configId: uin,
  uin,
  name: `合成账号${uin}`,
  hasName: true,
  avatarUrl: null,
  dbKey: '0123456789abcdef',
}));
let host: HTMLDivElement, root: Root;
const entered = vi.fn(),
  busy = vi.fn();
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.clearAllMocks();
  f.settings.startupReadOnly = false;
  f.settings.qqCapabilityMode = 'local';
  f.setCapability.mockReset().mockImplementation(async ({ mode }: { mode: QqCapabilityMode }) => {
    f.settings.qqCapabilityMode = mode;
    return { status: 'saved', mode };
  });
  f.test.mockResolvedValue({
    success: true,
    algo: { pageHmacAlgorithm: 'sha1', kdfHmacAlgorithm: 'sha1' },
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function Harness({
  mode,
  empty = false,
  autoTarget = null,
}: {
  mode: 'new' | 'existing';
  empty?: boolean;
  autoTarget?: AutoEnterTarget | null;
}) {
  const [selected, setSelected] = useState<UiAccount | null>(empty ? null : accounts[0]!);
  const [panelMode, setPanelMode] = useState(mode);
  const [qrActionHost, setQrActionHost] = useState<HTMLDivElement | null>(null);
  return [
    h('div', { key: 'tools', ref: setQrActionHost }),
    h(LoginPanel, {
      key: 'login',
      mode: panelMode,
      selected,
      accounts: empty ? [] : accounts,
      onSelect: (account) => {
        setSelected(account);
        setPanelMode('new');
      },
      autoTarget,
      onEntered: entered,
      onBusyChange: busy,
      qrActionHost,
    }),
  ];
}
async function mount(mode: 'new' | 'existing', empty = false, autoTarget?: AutoEnterTarget) {
  await act(async () => root.render(h(Harness, { mode, empty, autoTarget })));
}
async function click(label: string) {
  const button = [...host.querySelectorAll('button')].find(
    (item) => (item.getAttribute('aria-label') ?? item.textContent) === label,
  );
  if (!button) throw new Error(`missing ${label}`);
  await act(async () => button.click());
}
function qrSuccess(uin: string, key = 'abcdefghijklmnop') {
  act(() => {
    f.event({ kind: 'qrcode-state', state: 'confirmed', uin });
    f.event({ kind: 'result', result: { success: true, dbkey: key } });
  });
}
it('已保存账号一键打开，仍先验证密钥，密钥详情默认折叠', async () => {
  await mount('existing');
  expect(document.querySelector('.weq-key-recovery')).toBeNull();
  await click('打开账号');
  expect(f.test).toHaveBeenCalledWith({ uin: '10001', dbKey: accounts[0]!.dbKey });
  expect(f.open).toHaveBeenCalledWith(
    expect.objectContaining({ uin: '10001', dbKey: accounts[0]!.dbKey }),
  );
  expect(f.test.mock.invocationCallOrder[0]).toBeLessThan(f.open.mock.invocationCallOrder[0]!);
  expect(entered).toHaveBeenCalledWith('10001');
});
it.each([false, true])(
  '打开其他账号时默认关闭自动进入，保留原目标（独立窗口 %s）',
  async (independent) => {
    f.settings.startupReadOnly = independent;
    await mount('existing', false, { uin: '10002', configId: '10002' });
    const toggle = host.querySelector('[role="switch"][aria-label="下次打开自动进入该账号"]');
    expect(toggle?.getAttribute('aria-checked')).toBe('false');
    await click('打开账号');
    expect(entered).toHaveBeenCalledWith('10001');
    expect(f.setAuto).not.toHaveBeenCalled();
    expect(f.clearAuto).not.toHaveBeenCalled();
  },
);
it('独立窗口主动开启后，成功打开所选账号才将它设为默认', async () => {
  f.settings.startupReadOnly = true;
  await mount('existing', false, { uin: '10002', configId: '10002' });
  const toggle = host.querySelector<HTMLButtonElement>(
    '[role="switch"][aria-label="下次打开自动进入该账号"]',
  )!;
  await act(async () => toggle.click());
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  expect(f.setAuto).not.toHaveBeenCalled();
  await click('打开账号');
  expect(f.setAuto).toHaveBeenCalledWith({ uin: '10001' });
  expect(f.open.mock.invocationCallOrder[0]).toBeLessThan(f.setAuto.mock.invocationCallOrder[0]!);
});
it('当前默认账号显示开启，主动关闭只撤销这个数据源的默认设置', async () => {
  const target = { uin: '10001', configId: '10001' };
  await mount('existing', false, target);
  const toggle = host.querySelector<HTMLButtonElement>(
    '[role="switch"][aria-label="下次打开自动进入该账号"]',
  )!;
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  await act(async () => toggle.click());
  await click('打开账号');
  expect(f.clearAuto).toHaveBeenCalledWith(target);
  expect(f.setAuto).not.toHaveBeenCalled();
});
it('密钥失败先自动获取，只有获取失败才显示可编辑输入窗口', async () => {
  f.test.mockResolvedValueOnce({ success: false, error: '合成失效密钥' });
  await mount('existing');
  await click('打开账号');
  expect(f.qr).toHaveBeenCalledWith({ uin: '10001' });
  expect(document.querySelector('.weq-key-recovery')).toBeNull();
  act(() => f.event({ kind: 'result', result: { success: false, error: '合成获取失败' } }));
  expect(document.querySelector('.weq-key-recovery')?.textContent).toContain('合成获取失败');
  expect(document.querySelector<HTMLInputElement>('.weq-keyfield-text')?.readOnly).toBe(false);
  expect(f.open).not.toHaveBeenCalled();
  expect(busy).toHaveBeenLastCalledWith(false);
});
it('没有历史账号也能发起匿名扫码；未发现对应本地库时不冒用其他账号', async () => {
  const showError = vi.spyOn(useDialog.getState(), 'showError').mockImplementation(() => {});
  await mount('new', true);
  await click('扫码登录其他账号');
  expect(f.qr).toHaveBeenCalledWith(undefined);
  qrSuccess('99999');
  expect(showError).toHaveBeenCalledWith(
    '无法打开扫码账号',
    expect.stringContaining('未发现扫码账号的本地记录'),
  );
  expect(f.open).not.toHaveBeenCalled();
  expect(busy).toHaveBeenLastCalledWith(false);
});
it('扫码选中另一个已发现账号时保留该账号的新密钥，不能绑到原账号', async () => {
  await mount('new');
  await click('扫码登录其他账号');
  qrSuccess('10002');
  expect(host.querySelector('.weq-open-identity h2')?.textContent).toBe('合成账号10002');
  await click('打开账号');
  expect(f.test).toHaveBeenCalledWith({ uin: '10002', dbKey: 'abcdefghijklmnop' });
  expect(entered).toHaveBeenCalledWith('10002');
});
it('上方仍展示已保存账号时，扫码同号也会使用新获取的密钥', async () => {
  await mount('existing');
  await click('扫码登录其他账号');
  expect(host.querySelector('.weq-open-identity h2')?.textContent).toBe(accounts[0]!.name);
  qrSuccess('10001');
  await click('打开账号');
  expect(f.test).toHaveBeenLastCalledWith({ uin: '10001', dbKey: 'abcdefghijklmnop' });
});
it('取消扫码释放忙碌状态，旧订阅晚到回执不能改变密钥', async () => {
  await mount('new');
  await click('扫码登录其他账号');
  await click('取消扫码');
  qrSuccess('10002');
  expect(host.querySelector('.weq-open-identity h2')?.textContent).toBe('合成账号10001');
  expect(document.querySelector('.weq-key-recovery')).toBeNull();
  expect(f.open).not.toHaveBeenCalled();
  expect(busy).toHaveBeenLastCalledWith(false);
});
it('失效密钥自动获取成功后继续验证并打开，不弹出密钥窗口', async () => {
  f.test.mockResolvedValueOnce({ success: false });
  await mount('existing');
  await click('打开账号');
  await act(async () => qrSuccess('10001'));
  expect(f.test).toHaveBeenLastCalledWith({ uin: '10001', dbKey: 'abcdefghijklmnop' });
  expect(entered).toHaveBeenCalledWith('10001');
  expect(document.querySelector('.weq-key-recovery')).toBeNull();
});
it('未保存密钥也能打开并自动获取，没有独立密钥按钮', async () => {
  await mount('new');
  expect(host.querySelector('[aria-label="密钥与恢复"]')).toBeNull();
  await click('打开账号');
  expect(f.qr).toHaveBeenCalledWith({ uin: '10001' });
});
it('账号打开页直接选择带说明的档位，自动进入仍单独设置', async () => {
  await mount('existing');
  expect(host.querySelectorAll('.weq-login-options [role="switch"]')).toHaveLength(1);
  await click('QQ 能力档位');
  const options = [...document.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')];
  expect(options).toHaveLength(4);
  expect(options.every((option) => option.querySelector('small')?.textContent)).toBe(true);
  await act(async () =>
    options.find((option) => option.textContent?.startsWith('只读模式'))!.click(),
  );
  expect(f.setCapability).toHaveBeenCalledWith({ mode: 'read-only' });
  expect(host.querySelector('[role="combobox"]')?.textContent).toBe('只读模式');
});

it('选档遇到正在使用的代理时，取消确认会保留完整模式', async () => {
  f.settings.qqCapabilityMode = 'complete';
  f.setCapability.mockResolvedValueOnce({ status: 'confirm-disconnect' });
  const confirm = vi.spyOn(useDialog.getState(), 'confirm').mockResolvedValue(false);
  await mount('existing');
  await click('QQ 能力档位');
  await act(async () =>
    document.querySelector<HTMLElement>('[role="option"][data-value="local"]')!.click(),
  );
  expect(confirm).toHaveBeenCalledOnce();
  expect(f.setCapability.mock.calls).toEqual([[{ mode: 'local' }]]);
  expect(host.querySelector('[role="combobox"]')?.textContent).toBe('完整模式');
});

it('自动获取失败后手动输入新密钥可验证打开，无须修改已保存账号', async () => {
  f.test.mockResolvedValueOnce({ success: false });
  await mount('existing');
  await click('打开账号');
  act(() => f.event({ kind: 'result', result: { success: false } }));
  const input = document.querySelector<HTMLInputElement>('.weq-keyfield-text')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
      input,
      'abcdefghijklmnop',
    );
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () =>
    document.querySelector<HTMLButtonElement>('.weq-key-recovery .weq-action-primary')!.click(),
  );
  expect(f.open).toHaveBeenCalledWith(expect.objectContaining({ dbKey: 'abcdefghijklmnop' }));
  expect(document.querySelector('.weq-key-recovery')).toBeNull();
});
it('密钥验证异常也自动获取，获取的新密钥无效才显示输入窗口', async () => {
  f.test.mockRejectedValueOnce(Error('合成验证异常'));
  await mount('existing');
  await click('打开账号');
  f.test.mockResolvedValueOnce({ success: false, error: '合成新密钥无效' });
  await act(async () => qrSuccess('10001'));
  expect(document.querySelector('.weq-key-recovery')?.textContent).toContain('合成新密钥无效');
  expect(f.open).not.toHaveBeenCalled();
});
it('快登异常设备期间下发的二维码直接展示（手机未登录该账号时先扫码）', async () => {
  accounts[0]!.hasA1Key = true;
  try {
    await mount('new');
    await click('打开账号');
    expect(f.quick).toHaveBeenCalled();
    act(() =>
      f.event({
        kind: 'qrcode',
        url: 'https://qrcode.example/x',
        image: 'iVBORw0KGgo=',
        message: '手机 QQ 已登录该账号时点击“确认登录”；未登录时请先扫码登录',
      }),
    );
    expect(document.querySelector('[data-testid="qr-src"]')?.textContent).toBe('png');
    expect(document.querySelector('[data-testid="qr-status"]')?.textContent).toContain('扫码登录');
    act(() => f.event({ kind: 'qrcode-state', state: 'waiting-confirm' }));
    expect(document.querySelector('[data-testid="qr-status"]')?.textContent).toBe(
      '已扫码，请在手机上确认',
    );
    act(() => f.event({ kind: 'result', result: { success: true, dbkey: 'abcdefghijklmnop' } }));
    expect(document.querySelector('[data-testid="qr-dialog"]')).toBeNull();
    expect(host.querySelector('.weq-open-state')?.textContent).toBe('密钥已就绪');
  } finally {
    delete accounts[0]!.hasA1Key;
  }
});
