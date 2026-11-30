import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { JoinGroupDialog } from '../src/renderer/src/components/JoinGroupDialog';
import { ProjectGroupFeedback } from '../src/renderer/src/components/settings/ProjectGroupFeedback';
import { PROJECT_GROUP_CODE, PROJECT_GROUP_SHARE_URL } from '../src/shared/project_groups';

const mocks = vi.hoisted(() => ({
  acknowledge: vi.fn(async () => {}),
  openExternalLink: vi.fn(async () => ({ ok: true })),
}));
vi.mock('../src/renderer/src/components/GroupJoinQr', () => ({ GroupJoinQr: () => null }));
vi.mock('../src/renderer/src/lib/openExternalLink', () => ({
  openExternalLink: mocks.openExternalLink,
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    bootstrap: {
      getWelcomeAcknowledged: { useQuery: () => ({ data: true }) },
      getJoinGroupPromptAcknowledged: { useQuery: () => ({ data: false }) },
      acknowledgeJoinGroupPrompt: {
        useMutation: () => ({ mutateAsync: mocks.acknowledge, isLoading: false }),
      },
    },
    account: {
      getGroupJoinState: {
        useQuery: () => ({
          data: {
            inGroup: false,
            mode: 'browser',
            groupName: '合成群',
            groupCode: '10001',
            shareUrl: 'https://example.invalid',
          },
        }),
      },
      joinProjectGroup: { useMutation: () => ({ isLoading: false }) },
    },
  },
}));
let dispose = () => {};
afterEach(() => {
  dispose();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
function mount(content = h(JoinGroupDialog)) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  dispose = () => {
    act(() => root.unmount());
    host.remove();
  };
  act(() => root.render(content));
  return host;
}
it('点外仅临时关闭，不写入永久不再提醒标记', () => {
  mount();
  act(() => {
    document.body.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, cancelable: true }),
    );
    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  expect(document.querySelector('[aria-labelledby="weq-join-group-title"]')).toBeNull();
  expect(mocks.acknowledge).not.toHaveBeenCalled();
});
it('明确选择不再提醒才持久化标记', async () => {
  mount();
  await act(async () =>
    [...document.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === '不再提醒')!
      .click(),
  );
  expect(mocks.acknowledge).toHaveBeenCalledOnce();
});

it('已打开交流群时不显示加群弹窗，也不打开外部链接', async () => {
  const openJoined = vi.fn(async (isActive: () => boolean) => isActive());
  const host = mount(h(ProjectGroupFeedback, { onOpenJoinedProjectGroup: openJoined }));
  await act(async () => host.querySelector('button')!.click());
  expect(openJoined).toHaveBeenCalledOnce();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(mocks.openExternalLink).not.toHaveBeenCalled();
});

it('未加入交流群时提供扫码、复制群号和打开 QQ 分享页', async () => {
  const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const host = mount(h(ProjectGroupFeedback, { onOpenJoinedProjectGroup: async () => false }));
  await act(async () => host.querySelector('button')!.click());
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector('img')?.getAttribute('src')).toContain('WeQ_qr.jpg');
  expect(mocks.openExternalLink).not.toHaveBeenCalled();

  const [copy, join] = [...dialog.querySelectorAll('button')].slice(-2);
  await act(async () => copy!.click());
  expect(writeText).toHaveBeenCalledWith(PROJECT_GROUP_CODE);
  await act(async () => join!.click());
  expect(mocks.openExternalLink).toHaveBeenCalledWith(PROJECT_GROUP_SHARE_URL);
});
