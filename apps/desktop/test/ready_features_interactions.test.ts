import { act, createElement as h, useEffect, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QQ_REGIONS } from '@weqbot/protocol';
import { chooseFormOption } from './support/form-controls';
vi.mock(
  '../src/renderer/src/hooks/useContactDirectoryOrder',
  () => import('./support/contact-order.stub'),
);
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QzoneFriendPermissions } from '../src/renderer/src/components/qq-actions/QzoneFriendPermissions';
import { QqAvatar } from '../src/renderer/src/components/QqAvatar';
import { RegionEditor } from '../src/renderer/src/components/settings/EditableSelfProfileEditors';
import { SelfProfileProvider } from '../src/renderer/src/components/settings/SelfQQControls';
import { SelfProfileSlot } from '../src/renderer/src/components/SelfProfileFields';
import { GroupAlbumManagement } from '../src/renderer/src/components/qq-actions/GroupAlbumManagement';
import { QQExactLookup } from '../src/renderer/src/components/QQExactLookup';
import { CommonRelationships } from '../src/renderer/src/components/qq-actions/CommonRelationships';
import { ContactList } from '../src/renderer/src/im-template/template/conversationLists';
import { FriendDirectoryContext } from '../src/renderer/src/components/FriendDirectoryControls.shared';
import { ConversationDirectoryContext } from '../src/renderer/src/lib/conversationDirectory';
import { sharedGroupConversation } from '../src/renderer/src/components/ark/groupShareCard';
import { ContentSelectionProvider } from '../src/renderer/src/state/contentSelection';
import { useContentMultiSelect } from '../src/renderer/src/state/contentSelection.shared';
import { useViewState } from '../src/renderer/src/state/view';
import { ProfileNavigationContext } from '../src/renderer/src/lib/profileNavigation';
import { revealSetting } from '../src/renderer/src/components/settings/searchTarget';
import type { QQWriteBinding, QQWriteOutcome } from '../src/renderer/src/hooks/useQQWriteSession';

const state = vi.hoisted(() => ({
  config: 'source-a',
  permissionFailure: false,
  albumConfirmed: false,
  writeFeedback: undefined as string | undefined,
  permissions: {
    blocked: [] as Array<{ uin: string; name: string }>,
    hidden: [] as Array<{ uin: string; name: string }>,
  },
  writes: vi.fn(async (_name: string, _input: unknown) => ({ state: 'unconfirmed' as const })),
  reads: vi.fn(),
  special: vi.fn(async () => true),
  confirm: true,
  errors: {} as Record<string, string>,
  commonGroups: [{ groupCode: '123', name: '合成共同群' }],
  attributeFriendCount: 3 as number | null,
  searchFriends: [
    { uid: 'u_peer', uin: '10002', nick: '合成好友', remark: '好友备注' },
    { uid: 'u_self', uin: '10001', nick: '自己', remark: '' },
  ],
  profiles: [] as Array<{ uin: string; uid: string; nick: string }>,
}));
vi.mock('../src/renderer/src/components/Dialog', () => ({
  Modal: ({ children }: { children: ReactNode }) => h('div', { role: 'dialog' }, children),
  useDialog: () => async () => state.confirm,
}));
vi.mock('../src/renderer/src/components/Dialog.shared', () => ({
  Modal: ({ children }: { children: ReactNode }) => h('div', { role: 'dialog' }, children),
  useDialog: () => async () => state.confirm,
}));
vi.mock('../src/renderer/src/components/OverlayLayer', () => ({
  OverlayLayer: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../src/renderer/src/hooks/useFriendSpecialCare', () => ({
  useFriendSpecialCare: () => ({ enabled: false, disabled: false, change: state.special }),
}));
vi.mock('../src/renderer/src/hooks/useQQWriteSession', () => ({
  useQQWriteSession: () => ({
    binding: { expectedAccountUin: '10001', expectedAccountConfigId: state.config },
    available: true,
    busy: false,
    result: null,
    run: async (
      action: (b: QQWriteBinding) => Promise<QQWriteOutcome>,
      refresh?: () => Promise<unknown>,
      options?: { feedback?: string; readback?: () => Promise<boolean> },
    ) => {
      state.writeFeedback = options?.feedback;
      try {
        await action({ expectedAccountUin: '10001', expectedAccountConfigId: state.config });
        const confirmed = options?.readback ? await options.readback() : false;
        await refresh?.();
        return confirmed;
      } catch {
        return false;
      }
    },
  }),
}));
vi.mock('../src/renderer/src/trpc/client', () => {
  const albums = () =>
    state.albumConfirmed
      ? [{ id: 'new-album', title: '新相册', desc: '草稿', createUin: 10001 }]
      : [];
  return {
    client: {
      account: {
        getGroupDetail: { query: async () => null },
        getGroupExtendedProfile: { query: async () => null },
        listGroupAlbums: { query: async () => albums() },
        listGroupAlbumBrowse: { query: async () => ({ albums: albums(), complete: true }) },
        qqActions: {
          albumManagement: { mutate: (input: unknown) => state.writes('album', input) },
        },
      },
    },
    trpc: {
      useUtils: () => ({
        account: { contactMetrics: { snapshot: { invalidate: vi.fn() } } },
      }),
      account: {
        contactMetrics: {
          snapshot: { useQuery: () => ({ data: undefined }) },
          groupFriendSources: { useQuery: () => ({ data: undefined }) },
          changed: { useSubscription: vi.fn() },
        },
        getSelfProfile: { useQuery: () => ({ data: null }) },
        getGroupExtendedProfile: { useQuery: () => ({ data: undefined, isFetching: false }) },
        groupMemberPreview: {
          useQuery: () => ({ data: undefined, isFetching: false, error: null, refetch: vi.fn() }),
        },
        getProfileByUin: {
          useQuery: ({ uin }: { uin: string }) => ({
            data: state.profiles.find((row) => row.uin === uin),
          }),
        },
        searchQuick: {
          useQuery: () => ({
            data: { friends: state.searchFriends },
            isFetching: false,
            error: null,
          }),
        },
        getAccountConfig: { useQuery: () => ({ data: { uin: '10001', configId: state.config } }) },
        qqActions: {
          groupSelectedTags: { useQuery: () => ({ data: undefined }) },
          groupJoinManagement: { useQuery: () => ({ data: undefined }) },
          albumPermissions: {
            useQuery: () => ({
              data: {
                create: true,
                modify: false,
                upload: false,
                deleteMedia: false,
                top: false,
                deleteAlbum: false,
              },
              error: null,
            }),
          },
          groupPermissions: {
            useQuery: () => ({ data: { canManage: false, selfUin: '10001' }, error: null }),
          },
          qzoneFriendPermissionList: {
            useQuery: ({ kind }: { kind: 'blocked' | 'hidden' }) => ({
              data: state.permissions[kind],
              error:
                kind === 'hidden' && state.permissionFailure ? new Error('合成读取失败') : null,
              refetch: async () => ({ data: state.permissions[kind] }),
            }),
          },
          qzoneFriendPermission: {
            useMutation: () => ({
              mutateAsync: (input: unknown) => state.writes('permission', input),
            }),
          },
        },
        qqWrite: {
          selfState: { useQuery: () => ({ data: undefined }) },
          selfProfile: { useMutation: () => ({}) },
          editableSelfProfile: {
            useQuery: () => ({
              data: {
                birthday: '2000-02-29',
                email: state.errors.email ? null : 'synthetic@example.invalid',
                school: '合成学校',
                profession: 13,
                region: null,
                hometown: null,
                errors: state.errors,
              },
              refetch: async () => ({}),
            }),
          },
          profileRegions: {
            useQuery: () => ({
              data: {
                regions: [],
                professions: [
                  { value: 13, label: '学生' },
                  { value: 14, label: '工程师' },
                ],
              },
            }),
          },
          editSelfProfile: {
            useMutation: () => ({
              mutateAsync: (input: unknown) => state.writes('profile', input),
            }),
          },
          exactProfile: {
            useQuery: (input: { kind: string; target: string }, options: { enabled: boolean }) => {
              if (options.enabled) state.reads(input);
              return {
                data: options.enabled
                  ? {
                      kind: input.kind,
                      id: input.target,
                      name: '合成资料',
                      level: 10,
                      category: null,
                    }
                  : undefined,
                refetch: async () => ({}),
              };
            },
          },
          commonRelationships: {
            useQuery: () => ({
              data: {
                friendCount: 3,
                attributeFriendCount: state.attributeFriendCount,
                groups: state.commonGroups,
              },
            }),
          },
        },
      },
    },
  };
});
const cleanup: Array<() => void> = [];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useViewState.setState({ openedUin: '10001' });
  state.config = 'source-a';
  state.permissionFailure = false;
  state.confirm = true;
  state.albumConfirmed = false;
  state.writeFeedback = undefined;
  state.permissions = { blocked: [], hidden: [] };
  state.profiles = [];
  state.errors = {};
  state.commonGroups = [{ groupCode: '123', name: '合成共同群' }];
  state.attributeFriendCount = 3;
  state.writes.mockClear();
  state.reads.mockClear();
});
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
  queryClient.clear();
  useViewState.setState({ openedUin: null });
  vi.unstubAllGlobals();
});
// 共同群头像会打开共用的群名片，名片经 useGroupProfile 走 tanstack 查询。
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
function mount(render: () => ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const update = () =>
    act(() => root.render(h(QueryClientProvider, { client: queryClient }, render())));
  update();
  cleanup.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return { host, update };
}
function setValue(node: HTMLInputElement | HTMLTextAreaElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(
      node instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype,
      'value',
    )!.set!.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
function capturePermissions(host: HTMLElement, name: string) {
  const output = process.env.WEQ_PERMISSION_LAYOUT_DIR;
  if (!output) return;
  mkdirSync(output, { recursive: true });
  const snapshot = host.cloneNode(true) as HTMLElement;
  for (const image of snapshot.querySelectorAll('img'))
    image.outerHTML = renderToStaticMarkup(h(QqAvatar, { size: 24 }));
  const css = [
    'index.css',
    'settings-controls.css',
    'settings-query.css',
    'qq-actions.css',
    'qzone-permissions.css',
  ]
    .map((file) => readFileSync(resolve('src/renderer/src/styles', file), 'utf8'))
    .join('\n');
  writeFileSync(
    resolve(output, `${name}.html`),
    `<!doctype html><html lang="zh-CN" data-theme="light"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}\n*{box-sizing:border-box}body{margin:0;padding:24px;font-family:system-ui;background:var(--weq-bg-surface);color:var(--weq-fg-primary)}main{max-width:680px;margin:auto}</style><body><main class="weq-set">${snapshot.innerHTML}</main></body></html>`,
  );
}
function openPermissionList(host: HTMLElement, kind: 'blocked' | 'hidden') {
  const button = host.querySelector<HTMLButtonElement>(`[data-setting-id="qzone-${kind}"] button`)!;
  act(() => button.click());
}
describe('可接入功能交互回归', () => {
  it('空间一个名单失败不阻断另一个开关，失败项不能显示成已关闭', () => {
    state.permissionFailure = true;
    const f = mount(() => h(QzoneFriendPermissions, { targetUin: '10002' }));
    const toggles = [
      ...f.host.querySelectorAll<HTMLButtonElement>('[role="switch"], [role="checkbox"]'),
    ];
    expect(toggles).toHaveLength(2);
    expect(toggles[0]!.disabled).toBe(false);
    expect(toggles[1]!.disabled).toBe(true);
    expect(f.host.textContent).toContain('合成读取失败');
  });
  it('空间名单使用头像与昵称排列，不再逐人显示开关；移除只更新对应名单', async () => {
    state.permissions.blocked = [{ uin: '10002', name: '合成好友' }];
    const f = mount(() => h(QzoneFriendPermissions));
    const cleanupReveal = revealSetting(f.host, { settingId: 'qzone-blocked', item: '' });
    const manage = f.host.querySelector('[data-setting-id="qzone-blocked"] button');
    expect(document.activeElement).toBe(manage);
    expect(f.host.querySelector('[role="dialog"]')).toBeNull();
    expect(f.host.textContent).not.toContain('合成好友');
    expect(f.host.querySelector('[data-setting-id="qzone-blocked"]')?.textContent).toContain(
      '1 人',
    );
    cleanupReveal();
    openPermissionList(f.host, 'blocked');
    expect(f.host.querySelector('[role="dialog"] [role="switch"]')).toBeNull();
    expect(f.host.querySelector('.weq-qzone-permission-users img')).not.toBeNull();
    expect(f.host.querySelector('.weq-qzone-permission-users')?.textContent).toContain('合成好友');
    const remove = f.host.querySelector<HTMLButtonElement>(
      '[aria-label^="从不让 ta 看我的空间移除"]',
    )!;
    state.writes.mockImplementationOnce(async () => {
      state.permissions.blocked = [];
      return { state: 'unconfirmed' };
    });
    await act(async () => {
      remove.click();
      await vi.dynamicImportSettled();
    });
    expect(state.writeFeedback).toBe('failure-only');
    expect(state.writes).toHaveBeenCalledWith('permission', {
      expectedAccountUin: '10001',
      expectedAccountConfigId: 'source-a',
      kind: 'blocked',
      targetUin: '10002',
      enabled: false,
    });
    f.update();
    expect(f.host.querySelector('[aria-label^="从不让 ta 看我的空间移除"]')).toBeNull();
    expect(f.host.querySelector('[data-setting-id="qzone-blocked"]')?.textContent).toContain(
      '0 人',
    );
  });
  it('名单未返回昵称时使用本地资料补齐，点击头像昵称打开对应名片', () => {
    state.permissions.blocked = [{ uin: '10002', name: '' }];
    state.profiles = [{ uin: '10002', uid: 'u_peer', nick: '本地昵称' }];
    const open = vi.fn();
    const f = mount(() =>
      h(ProfileNavigationContext.Provider, { value: open }, h(QzoneFriendPermissions)),
    );
    openPermissionList(f.host, 'blocked');
    const profile = f.host.querySelector<HTMLButtonElement>('.weq-qzone-permission-profile')!;
    expect(profile.textContent).toContain('本地昵称');
    expect(profile.textContent).not.toContain('10002');
    act(() => profile.click());
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'u_peer', identityValue: '10002', displayName: '本地昵称' }),
      expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
    );
  });
  it('空间名单取消移除不提交，长昵称与缺少昵称的号码仍可通过悬停辨认', async () => {
    state.permissions.blocked = [
      { uin: '10002', name: '合成好友' },
      { uin: '10003', name: '很长很长的好友昵称用于检查换行和省略号显示' },
      { uin: '10004', name: '' },
      { uin: '10005', name: '另一位好友' },
    ];
    state.confirm = false;
    const f = mount(() => h(QzoneFriendPermissions));
    openPermissionList(f.host, 'blocked');
    capturePermissions(f.host, 'lists');
    await act(async () => {
      f.host.querySelector<HTMLButtonElement>('[aria-label^="从不让 ta 看我的空间移除"]')!.click();
      await vi.dynamicImportSettled();
    });
    expect(state.writes).not.toHaveBeenCalled();
    expect(f.host.querySelector('.weq-qzone-permission-profile[title*="10004"]')).not.toBeNull();
    expect(f.host.textContent).toContain('昵称未获取');
    act(() =>
      f.host.querySelector<HTMLButtonElement>('[aria-label="关闭不让 ta 看我的空间"]')!.click(),
    );
    openPermissionList(f.host, 'hidden');
    await act(async () => {
      f.host.querySelector<HTMLButtonElement>('[aria-label="添加到不看 ta 的空间"]')!.click();
      await vi.dynamicImportSettled();
    });
    setValue(f.host.querySelector('input')!, '合成');
    capturePermissions(f.host, 'adding');
  });
  it('空间名单可搜索添加好友，读回未确认时保留输入，确认后收起', async () => {
    const f = mount(() => h(QzoneFriendPermissions));
    openPermissionList(f.host, 'hidden');
    await act(async () => {
      f.host.querySelector<HTMLButtonElement>('[aria-label="添加到不看 ta 的空间"]')!.click();
      await vi.dynamicImportSettled();
    });
    setValue(f.host.querySelector('input')!, '合成');
    expect(f.host.querySelector('.weq-qzone-permission-candidates')?.textContent).not.toContain(
      '自己',
    );
    const add = () => f.host.querySelector<HTMLButtonElement>('[title="添加 好友备注"]')!;
    await act(async () => {
      add().click();
      await vi.dynamicImportSettled();
    });
    expect(f.host.querySelector('input')?.value).toBe('合成');
    state.writes.mockImplementationOnce(async () => {
      state.permissions.hidden = [{ uin: '10002', name: '合成好友' }];
      return { state: 'unconfirmed' };
    });
    await act(async () => {
      add().click();
      await vi.dynamicImportSettled();
    });
    expect(state.writes).toHaveBeenLastCalledWith('permission', {
      expectedAccountUin: '10001',
      expectedAccountConfigId: 'source-a',
      kind: 'hidden',
      targetUin: '10002',
      enabled: true,
    });
    expect(f.host.querySelector('input')).toBeNull();
    expect(f.host.querySelector('[role="dialog"]')?.textContent).toContain('合成好友');
  });
  it('空间名单拒绝重复、本人和无效号码，直接输入 QQ 号可添加；切数据源清空草稿', async () => {
    state.permissions.blocked = [{ uin: '10002', name: '已添加' }];
    const f = mount(() => h(QzoneFriendPermissions));
    openPermissionList(f.host, 'blocked');
    await act(async () => {
      f.host.querySelector<HTMLButtonElement>('[aria-label="添加到不让 ta 看我的空间"]')!.click();
      await vi.dynamicImportSettled();
    });
    for (const value of ['10001', '10002', '00003', '12', '1234567890123']) {
      setValue(f.host.querySelector('input')!, value);
      expect(f.host.querySelector<HTMLButtonElement>('[aria-label="添加此 QQ 号"]')!.disabled).toBe(
        true,
      );
      expect(f.host.querySelector('[title="添加 好友备注"]')).toBeNull();
    }
    setValue(f.host.querySelector('input')!, '10003');
    await act(async () => {
      f.host
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await vi.dynamicImportSettled();
    });
    expect(state.writes).toHaveBeenCalledWith(
      'permission',
      expect.objectContaining({ kind: 'blocked', targetUin: '10003', enabled: true }),
    );
    expect(f.host.querySelector('input')?.value).toBe('10003');
    state.config = 'source-b';
    f.update();
    expect(f.host.querySelector('input')).toBeNull();
  });
  it('空间名单读取失败不冒充空名单，禁用添加与移除，但不阻断另一名单', () => {
    state.permissionFailure = true;
    state.permissions.hidden = [{ uin: '10002', name: '缓存好友' }];
    const f = mount(() => h(QzoneFriendPermissions));
    expect(f.host.querySelector('[data-setting-id="qzone-hidden"]')?.textContent).not.toContain(
      '1 人',
    );
    openPermissionList(f.host, 'blocked');
    expect(
      f.host.querySelector<HTMLButtonElement>('[aria-label="添加到不让 ta 看我的空间"]')!.disabled,
    ).toBe(false);
    act(() =>
      f.host.querySelector<HTMLButtonElement>('[aria-label="关闭不让 ta 看我的空间"]')!.click(),
    );
    openPermissionList(f.host, 'hidden');
    expect(
      f.host.querySelector<HTMLButtonElement>('[aria-label="添加到不看 ta 的空间"]')!.disabled,
    ).toBe(true);
    expect(
      f.host.querySelector<HTMLButtonElement>('[aria-label^="从不看 ta 的空间移除"]')!.disabled,
    ).toBe(true);
    expect(f.host.textContent).toContain('缓存好友');
    expect(f.host.textContent).toContain('合成读取失败');
  });
  it('邮箱旧值读取失败仍可提交新值，未确认时保留编辑', async () => {
    state.errors = { email: '邮箱读取失败' };
    const f = mount(() =>
      h(
        SelfProfileProvider,
        null,
        h(SelfProfileSlot, { field: 'birthday' }),
        h(SelfProfileSlot, { field: 'email' }),
        h(SelfProfileSlot, { field: 'profession' }),
      ),
    );
    act(() => f.host.querySelector<HTMLButtonElement>('[aria-label="编辑生日"]')!.click());
    expect(f.host.querySelector<HTMLButtonElement>('[aria-label="保存生日"]')!.disabled).toBe(
      false,
    );
    act(() => f.host.querySelector<HTMLButtonElement>('[aria-label="编辑邮箱"]')!.click());
    const email = f.host.querySelector<HTMLInputElement>('input[aria-label="邮箱"]')!;
    setValue(email, 'new@example.invalid');
    await act(async () => {
      f.host.querySelector<HTMLButtonElement>('[aria-label="保存邮箱"]')!.click();
      await vi.dynamicImportSettled();
    });
    expect(state.writes).toHaveBeenCalledWith('profile', {
      expectedAccountUin: '10001',
      expectedAccountConfigId: 'source-a',
      patch: { email: 'new@example.invalid' },
    });
    expect(email.value).toBe('new@example.invalid');
    expect(f.host.contains(email)).toBe(true);
  });
  it('职业展开后确认保存单字段，浏览态没有输入框', async () => {
    const f = mount(() =>
      h(
        SelfProfileProvider,
        null,
        h(SelfProfileSlot, { field: 'birthday' }),
        h(SelfProfileSlot, { field: 'email' }),
        h(SelfProfileSlot, { field: 'profession' }),
      ),
    );
    expect(f.host.querySelector('input, select')).toBeNull();
    act(() => f.host.querySelector<HTMLButtonElement>('[aria-label="编辑职业"]')!.click());
    expect(f.host.querySelector('[aria-label="保存职业"]')).not.toBeNull();
    const select = f.host.querySelector<HTMLButtonElement>('[aria-label="职业"]')!;
    await act(async () => {
      chooseFormOption(select, '14');

      await vi.dynamicImportSettled();
    });
    await act(async () => {
      f.host.querySelector<HTMLButtonElement>('[aria-label="保存职业"]')!.click();
      await vi.dynamicImportSettled();
    });
    expect(state.writes).toHaveBeenCalledOnce();
    expect(state.writes).toHaveBeenCalledWith('profile', {
      expectedAccountUin: '10001',
      expectedAccountConfigId: 'source-a',
      patch: { profession: 14 },
    });
    expect(f.host.querySelector('[aria-label="编辑生日"]')).not.toBeNull();
  });
  it.each([3, 4] as const)('地区 %i 层改选不限后清空下级并可保存', async (layers) => {
    const saved = vi.fn(async () => true);
    const f = mount(() =>
      h(RegionEditor, {
        label: '地区',
        value: ['1', '35', '2', '3'].slice(0, layers),
        layers,
        regions: QQ_REGIONS,
        disabled: false,
        onSave: saved,
      }),
    );
    const selects = [...f.host.querySelectorAll('select')];
    await act(async () => {
      selects[1]!.value = '0';
      selects[1]!.dispatchEvent(new Event('change', { bubbles: true }));

      await vi.dynamicImportSettled();
    });
    expect(selects.map((select) => select.value)).toEqual(['1', ...Array(layers - 1).fill('0')]);
    expect(selects[2]!.disabled).toBe(true);
    expect(selects[1]!.selectedOptions[0]!.textContent).toBe('不限');
    await act(async () => {
      f.host.querySelector<HTMLButtonElement>('[aria-label="保存地区"]')!.click();
      await vi.dynamicImportSettled();
    });
    expect(saved).toHaveBeenCalledWith(['1', ...Array(layers - 1).fill('0')]);
  });
  it('未知地区不自动写为不限，选定国家后允许只保存国家', async () => {
    const saved = vi.fn(async () => true);
    const f = mount(() =>
      h(RegionEditor, {
        label: '地区',
        value: null,
        layers: 3,
        regions: QQ_REGIONS,
        disabled: false,
        onSave: saved,
      }),
    );
    const save = f.host.querySelector<HTMLButtonElement>('[aria-label="保存地区"]')!;
    expect(save.disabled).toBe(true);
    const country = f.host.querySelector('select')!;
    await act(async () => {
      country.value = '1';
      country.dispatchEvent(new Event('change', { bubbles: true }));

      await vi.dynamicImportSettled();
    });
    expect(save.disabled).toBe(false);
    await act(async () => {
      save.click();
      await vi.dynamicImportSettled();
    });
    expect(saved).toHaveBeenCalledWith(['1', '0', '0']);
  });
  it('官方缺省省级仍保留可选城市，切换国家不会沿用旧城市', async () => {
    const f = mount(() =>
      h(RegionEditor, {
        label: '地区',
        value: ['DEU', '0', 'SWH', '0'],
        layers: 4,
        regions: QQ_REGIONS,
        disabled: false,
        onSave: async () => true,
      }),
    );
    const selects = [...f.host.querySelectorAll('select')];
    expect(selects[1]!.disabled).toBe(true);
    expect(selects[2]!.disabled).toBe(false);
    expect(selects[2]!.value).toBe('SWH');
    await act(async () => {
      selects[0]!.value = '0';
      selects[0]!.dispatchEvent(new Event('change', { bubbles: true }));

      await vi.dynamicImportSettled();
    });
    expect(selects.map((select) => select.value)).toEqual(['0', '0', '0', '0']);
    expect(selects.slice(1).every((select) => select.disabled)).toBe(true);
  });
  it('相册未确认时保留草稿与弹窗，不把已有同名相册误当成新增成功', async () => {
    const changed = vi.fn();
    const f = mount(() => h(GroupAlbumManagement, { groupCode: '123', onChanged: changed }));
    await act(async () => {
      f.host.querySelector<HTMLButtonElement>('[aria-label="新建相册"]')!.click();
      await vi.dynamicImportSettled();
    });
    setValue(f.host.querySelector('input')!, '新相册');
    setValue(f.host.querySelector('textarea')!, '草稿');
    await act(async () => {
      f.host
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await vi.dynamicImportSettled();
    });
    expect(f.host.querySelector('textarea')!.value).toBe('草稿');
    expect(changed).not.toHaveBeenCalled();
    state.albumConfirmed = true;
    await act(async () => {
      f.host
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await vi.dynamicImportSettled();
    });
    // 新建的读回必须出现本次新增 ID；已有同名相册不能误判为新建成功。
    expect(changed).not.toHaveBeenCalled();
  });
  it('新建相册读回本次新增 ID 后才关闭编辑器', async () => {
    const changed = vi.fn();
    const f = mount(() => h(GroupAlbumManagement, { groupCode: '123', onChanged: changed }));
    await act(async () => {
      f.host.querySelector<HTMLButtonElement>('[aria-label="新建相册"]')!.click();
      await vi.dynamicImportSettled();
    });
    setValue(f.host.querySelector('input')!, '新相册');
    setValue(f.host.querySelector('textarea')!, '草稿');
    state.writes.mockImplementationOnce(async () => {
      state.albumConfirmed = true;
      return { state: 'unconfirmed' };
    });
    await act(async () => {
      f.host
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await vi.dynamicImportSettled();
    });
    expect(changed).toHaveBeenCalledOnce();
    expect(f.host.querySelector('form')).toBeNull();
  });
  it('相册编辑切数据源后不保留旧草稿', async () => {
    const f = mount(() => h(GroupAlbumManagement, { groupCode: '123', onChanged: vi.fn() }));
    await act(async () => {
      f.host.querySelector<HTMLButtonElement>('[aria-label="新建相册"]')!.click();
      await vi.dynamicImportSettled();
    });
    setValue(f.host.querySelector('input')!, '旧来源');
    state.config = 'source-b';
    f.update();
    expect(f.host.querySelector('form')).toBeNull();
  });
  it.each(['user', 'group'] as const)(
    '独立号码搜索 %s 只在提交后读取，结果不冒充添加成功',
    async (kind) => {
      const f = mount(() => h(QQExactLookup, { kind, onClose: vi.fn() }));
      expect(f.host.querySelector('[role="tablist"]')).toBeNull();
      expect(f.host.querySelector('h3')?.textContent).toBe(
        kind === 'user' ? 'QQ 号搜索' : '群号搜索',
      );
      setValue(f.host.querySelector('input')!, '10002');
      expect(state.reads).not.toHaveBeenCalled();
      await act(async () => {
        f.host
          .querySelector('form')!
          .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await vi.dynamicImportSettled();
      });
      expect(state.reads).toHaveBeenCalledWith(expect.objectContaining({ kind, target: '10002' }));
      expect(f.host.textContent).toContain('合成资料');
      expect(f.host.textContent).not.toContain('添加成功');
    },
  );
  it('名片直接展示共同数量，列表需要手动打开，不额外显示完整性标签', async () => {
    const f = mount(() => h(CommonRelationships, { uin: '10002' }));
    // 名片统一改用 ContactRow（weq-profile-data-* 行模型）。
    const rows = [...f.host.querySelectorAll('.weq-profile-data-row')];
    expect(
      rows.map((row) => row.querySelector('.weq-profile-data-label')?.textContent?.trim()),
    ).toEqual(['共同好友', '共同群']);
    // 共同好友是纯文本值，共同群是可点行（button，title「查看共同群列表」）。
    expect(
      rows.map((row) => row.querySelector('.weq-profile-data-value')?.textContent?.trim()),
    ).toEqual(['3', '1']);
    expect(rows[1]!.querySelector('.weq-contact-value')).not.toBeNull();
    expect(f.host.textContent).not.toContain('合成共同群');
    await act(async () => {
      [...f.host.querySelectorAll('button')]
        .find((node) => node.title === '查看共同群列表')!
        .click();
      await vi.dynamicImportSettled();
    });
    expect(f.host.textContent).toContain('合成共同群');
    expect(f.host.textContent).not.toContain('不完整');
  });
  it('共同好友数不同则按来源展示，缺少共同属性则显示已有计数', () => {
    state.attributeFriendCount = 31;
    const both = mount(() => h(CommonRelationships, { uin: '10002' }));
    const value = both.host.querySelector('.weq-profile-data-value');
    expect(value?.textContent?.trim()).toBe('31 / 3');
    expect(value?.querySelector('[title="共同属性接口返回的数据"]')?.textContent).toBe('31');
    expect(value?.querySelector('[title="批量加好友接口返回的数据"]')?.textContent).toBe('3');

    state.attributeFriendCount = null;
    const batch = mount(() => h(CommonRelationships, { uin: '10002' }));
    expect(batch.host.querySelector('.weq-profile-data-value')?.textContent?.trim()).toBe('3');
  });
  it('共同群头像打开对应群名片，关闭名片后仍保留列表', async () => {
    const f = mount(() => h(CommonRelationships, { uin: '10002' }));
    await act(async () => {
      f.host.querySelector<HTMLButtonElement>('[title="查看共同群列表"]')!.click();
      await vi.dynamicImportSettled();
    });
    const avatar = f.host.querySelector<HTMLButtonElement>(
      '[aria-label="查看 合成共同群 的群名片"]',
    );
    expect(avatar).not.toBeNull();
    await act(async () => {
      avatar!.click();
      await vi.dynamicImportSettled();
    });
    // 群名片是 portal 浮层，要在 document 上找；关闭按钮文案已统一为「关闭群资料」。
    const groupCard = document.querySelector('[aria-label="群资料"]');
    expect(groupCard?.textContent).toContain('合成共同群');
    expect(groupCard?.textContent).toContain('123');
    // 快速名片只给身份与成员数量，不展开成员列表（列表头是「群成员」浮层）。
    expect(groupCard?.querySelector('.weq-group-member-list-header')).toBeNull();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="关闭群资料"]')!.click();
      await vi.dynamicImportSettled();
    });
    expect(document.querySelector('[aria-label="群资料"]')).toBeNull();
    expect(f.host.querySelector('[aria-label="查看 合成共同群 的群名片"]')).not.toBeNull();
  });
  it('共同群优先复用已收录的群资料，不显示伪造的零成员信息', async () => {
    const conversation = sharedGroupConversation({ code: '123', name: '已收录的群', avatar: '' });
    conversation.group.memberCount = 42;
    conversation.group.announcement = '已有的群公告';
    const f = mount(() =>
      h(
        ConversationDirectoryContext.Provider,
        {
          value: {
            virtual: [],
            real: [conversation],
            onVirtual: vi.fn(),
            onCreate: vi.fn(),
          },
        },
        h(CommonRelationships, { uin: '10002' }),
      ),
    );
    await act(async () => {
      f.host.querySelector<HTMLButtonElement>('[title="查看共同群列表"]')!.click();
      await vi.dynamicImportSettled();
    });
    await act(async () => {
      f.host.querySelector<HTMLButtonElement>('[aria-label="查看 合成共同群 的群名片"]')!.click();
      await vi.dynamicImportSettled();
    });
    const profile = document.querySelector('[aria-label="群资料"]')!;
    expect(profile.textContent).toContain('已收录的群');
    // 成员数在名片的「成员」分区行里，旧的成员列表头已移除。
    const memberCountRow = [...profile.querySelectorAll('.weq-profile-data-row')].find(
      (row) => row.querySelector('.weq-profile-data-label')?.textContent?.trim() === '群成员数',
    );
    expect(memberCountRow?.querySelector('.weq-profile-data-value')?.textContent).toContain('42');
    // 清单 G04：公告只在完整资料页显示，快速名片不再展示公告正文。
    expect(profile.textContent).not.toContain('已有的群公告');
  });
  it('空共同群保留零数量和空态，切换数据源后关闭旧列表', async () => {
    state.commonGroups = [];
    const f = mount(() => h(CommonRelationships, { uin: '10002' }));
    const trigger = f.host.querySelector<HTMLButtonElement>('[title="查看共同群列表"]')!;
    expect(trigger.disabled).toBe(false);
    await act(async () => {
      trigger.click();
      await vi.dynamicImportSettled();
    });
    expect(f.host.textContent).toContain('暂无共同群');
    state.config = 'source-b';
    f.update();
    expect(f.host.querySelector('[role="dialog"]')).toBeNull();
  });
  it('联系人菜单保留分析、备注、导出、漫游和特别关心，排除已读与置顶', async () => {
    const contact = {
      id: 'u_a',
      identityLabel: 'QQ',
      identityValue: '10002',
      username: 'u_a',
      displayName: '合成好友',
      kind: 'human',
      categoryId: 0,
    };
    const f = mount(() =>
      h(
        ContentSelectionProvider,
        null,
        h(
          ConversationDirectoryContext.Provider,
          {
            value: {
              virtual: [],
              onVirtual: vi.fn(),
              onCreate: vi.fn(),
              onAnalyze: vi.fn(),
              onEditRemark: vi.fn(),
              onRoaming: vi.fn(),
            },
          },
          h(ContactList, { contacts: [contact], activeContactId: null, onSelect: vi.fn() }),
        ),
      ),
    );
    await act(async () => {
      f.host.querySelector<HTMLButtonElement>('.contact-cat-header')!.click();
      await vi.dynamicImportSettled();
    });
    await act(async () => {
      f.host
        .querySelector('.contact-cat-row')!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 30, clientY: 40 }));
      await vi.dynamicImportSettled();
    });
    const labels = [...f.host.querySelectorAll('[role="menuitem"]')].map(
      (node) => node.textContent,
    );
    for (const label of ['分析', '修改好友备注', '导出', '拉取漫游消息', '特别关心'])
      expect(labels).toContain(label);
    expect(labels.some((label) => /置顶|已读|未读/.test(label ?? ''))).toBe(false);
  });
  it('多选好友拖拽带上完整选区，分组排序不能越过特殊分组', async () => {
    function Selected() {
      const { setSelectionMode, setSelectedIds } = useContentMultiSelect({
        kind: 'contacts',
        container: 'friends',
      });
      useEffect(() => {
        setSelectionMode(true);
        setSelectedIds(new Set(['u_a', 'u_b']));
      }, [setSelectionMode, setSelectedIds]);
      return null;
    }
    const move = vi.fn(),
      sort = vi.fn();
    const contacts = ['a', 'b'].map((id, index) => ({
      id: `u_${id}`,
      identityLabel: 'QQ',
      identityValue: `1000${index + 2}`,
      username: id,
      displayName: `合成好友${id}`,
      kind: 'human',
      categoryId: index ? 5 : 0,
    }));
    const categories = [
      { id: 0, name: '默认', buddyCount: 1, sortOrder: 0 },
      { id: 5, name: '同学', buddyCount: 1, sortOrder: 1 },
    ];
    const f = mount(() =>
      h(
        ContentSelectionProvider,
        null,
        h(Selected),
        h(
          FriendDirectoryContext.Provider,
          {
            value: {
              categories,
              assignments: new Map(),
              busy: false,
              available: true,
              create: vi.fn(),
              edit: vi.fn(),
              move,
              sort,
            },
          },
          h(ContactList, {
            contacts,
            specialSections: [{ id: 'special:care', name: '特别关心', items: [] }],
            activeContactId: null,
            onSelect: vi.fn(),
          }),
        ),
      ),
    );
    const headers = [...f.host.querySelectorAll<HTMLButtonElement>('.contact-cat-header')];
    const special = headers.find((node) => node.textContent?.includes('特别关心'))!;
    const normal = headers.find((node) => node.textContent?.includes('默认'))!;
    const other = headers.find((node) => node.textContent?.includes('同学'))!;
    expect(headers.every((node) => node.getAttribute('aria-expanded') === 'false')).toBe(true);
    expect(f.host.querySelector('.contact-cat-row')).toBeNull();
    await act(async () => {
      normal.click();
      await vi.dynamicImportSettled();
    });
    expect(other.getAttribute('aria-expanded')).toBe('false');
    expect(normal.getAttribute('aria-expanded')).toBe('true');
    await act(async () => {
      f.host
        .querySelector('.contact-cat-row')!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 30, clientY: 40 }));
      await vi.dynamicImportSettled();
    });
    const moveEntry = [...f.host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (node) => node.textContent === '移动分组',
    );
    expect(moveEntry).toBeDefined();
    await act(async () => {
      moveEntry!.click();
      await vi.dynamicImportSettled();
    });
    expect(move).toHaveBeenCalledWith(['u_a', 'u_b']);
    move.mockClear();
    expect(special.getAttribute('draggable')).not.toBe('true');
    const transfer = { effectAllowed: 'move', dropEffect: 'move', setData: vi.fn() };
    const drag = (node: HTMLElement, type: string, clientY = 0) => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY });
      Object.defineProperty(event, 'dataTransfer', { value: transfer });
      node.dispatchEvent(event);
    };
    await act(async () => {
      drag(f.host.querySelector('.contact-cat-row')!, 'dragstart');
      drag(other, 'drop');

      await vi.dynamicImportSettled();
    });
    expect(move).toHaveBeenCalledWith(['u_a', 'u_b'], 5);
    move.mockClear();
    const otherGroup = other.parentElement!;
    vi.spyOn(otherGroup, 'getBoundingClientRect').mockReturnValue({
      top: 100,
      height: 100,
    } as DOMRect);
    await act(async () => {
      other.click();
      await vi.dynamicImportSettled();
    });
    const insideRow = otherGroup.querySelector<HTMLElement>('.contact-cat-row')!;
    expect(insideRow).not.toBeNull();
    await act(async () => {
      drag(f.host.querySelector('.contact-cat-row')!, 'dragstart');
      drag(insideRow, 'dragover', 170);

      await vi.dynamicImportSettled();
    });
    expect(otherGroup.classList.contains('is-contact-drop-target')).toBe(true);
    expect(otherGroup.dataset.dropPosition).toBeUndefined();
    await act(async () => {
      drag(insideRow, 'drop', 170);
      await vi.dynamicImportSettled();
    });
    expect(move).toHaveBeenCalledWith(['u_a', 'u_b'], 5);
    expect(otherGroup.classList.contains('is-contact-drop-target')).toBe(false);
    await act(async () => {
      drag(normal, 'dragstart');
      drag(special, 'drop');

      await vi.dynamicImportSettled();
    });
    expect(sort).not.toHaveBeenCalled();
    await act(async () => {
      drag(normal, 'dragstart');
      drag(insideRow, 'dragover', 120);

      await vi.dynamicImportSettled();
    });
    expect(otherGroup.dataset.dropPosition).toBe('before');
    expect(otherGroup.classList.contains('is-contact-drop-target')).toBe(false);
    expect(other.style.outline).toBe('');
    await act(async () => {
      drag(insideRow, 'dragover', 180);
      await vi.dynamicImportSettled();
    });
    expect(otherGroup.dataset.dropPosition).toBe('after');
    await act(async () => {
      drag(insideRow, 'drop', 180);
      await vi.dynamicImportSettled();
    });
    expect(sort).toHaveBeenCalledWith(0, 5, 'after');
    expect(otherGroup.dataset.dropPosition).toBeUndefined();
    await act(async () => {
      drag(normal, 'dragstart');
      drag(other, 'dragover', 110);

      await vi.dynamicImportSettled();
    });
    expect(otherGroup.dataset.dropPosition).toBe('before');
    await act(async () => {
      drag(normal, 'dragend');
      await vi.dynamicImportSettled();
    });
    expect(otherGroup.dataset.dropPosition).toBeUndefined();
    await act(async () => {
      normal.click();
      await vi.dynamicImportSettled();
    });
    expect(normal.getAttribute('aria-expanded')).toBe('false');
    expect(other.getAttribute('aria-expanded')).toBe('true');
  });
});
