import { act, createElement as h, useState } from 'react';
import { createRoot as createDomRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { ConversationDirectoryContext } from '../src/renderer/src/lib/conversationDirectory';
import { avatarFromUin } from '../src/renderer/src/lib/avatarResolver';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useViewState } from '../src/renderer/src/state/view';
import {
  ContactProfileDialog,
  GroupProfileDialog,
} from '../src/renderer/src/im-template/template/profilePanes';
import type { Contact, GroupConversation } from '../src/renderer/src/im-template/template/types';
import { GroupInfoPanel } from '../src/renderer/src/im-template/template/groupInfoPanel';
import {
  ChatNavigationContext,
  GroupMessagePreviewContext,
  GroupSpeechPreviewContext,
} from '../src/renderer/src/lib/chatNavigation';
import { QzoneNavigationContext } from '../src/renderer/src/lib/qzoneNavigation';
import { ContactWorkspaceNavigationContext } from '../src/renderer/src/lib/profileNavigation';
import { ChatMainContent } from '../src/renderer/src/im-template/template/chatMainContent';
import { useTabActive } from '../src/renderer/src/components/RetainedTabs.shared';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { normalizeContactCard } from '@weq/service/contact-card';
import { ContactIdentity } from '../src/renderer/src/components/contactProfile/ContactContent';
beforeEach(() => useViewState.setState({ openedUin: '10001' }));
function createRoot(host: Element) {
  const root = createDomRoot(host);
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    render: (node: ReactNode) =>
      root.render(
        h(
          QueryClientProvider,
          { client: cache },
          h(
            ConversationDirectoryContext.Provider,
            {
              value: {
                virtual: [],
                real: [],
                profileConversationExists: () => true,
                onVirtual: vi.fn(),
                onCreate: vi.fn(),
              },
            },
            node,
          ),
        ),
      ),
    unmount: () => {
      root.unmount();
      cache.clear();
    },
  };
}
function sectionButton(host: ParentNode, label: string) {
  return [...host.querySelectorAll<HTMLButtonElement>('.weq-profile-directory button')].find(
    (button) => button.textContent?.includes(label),
  )!;
}

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      getProfile: { query: async () => null },
      getProfileByUin: { query: async () => null },
      getGroupDetail: { query: async () => null },
      listGroupMembers: { query: async () => [] },
      getGroupExtendedProfile: { query: async () => null },
      getCardDisplayNames: { query: async () => ({ name: '', remark: '' }) },
      dressup: { peerQqShow: { query: async () => null }, peerHome: { query: async () => null } },
    },
  },
  trpc: {
    bootstrap: {
      getSettings: { useQuery: () => ({ data: { contactCard: { visible: { common: true } } } }) },
    },
    useUtils: () => ({
      invalidate: async () => undefined,
      account: { intentSense: { getProfile: { setData: vi.fn() } } },
    }),
    account: {
      getOnlineStatus: { useQuery: () => ({ data: undefined }) },
      groupMemberPreview: { useQuery: () => ({ data: undefined }) },
      listGroupLeftMembers: { useQuery: () => ({ data: [], isFetching: false }) },
      qqActions: {
        groupSelectedTags: { useQuery: () => ({}) },
        groupPermissions: { useQuery: () => ({ data: undefined }) },
        groupJoinManagement: { useQuery: () => ({ data: undefined }) },
        todoList: { useQuery: () => ({ data: [] }) },
        todoLocalList: { useQuery: () => ({ data: [] }) },
      },
      profileExtras: new Proxy(
        {},
        {
          get: () => ({
            useQuery: () => ({ data: undefined, isFetching: false, refetch: vi.fn() }),
          }),
        },
      ),
      intentSense: {
        getStatus: { useQuery: () => ({ data: { profileEnabled: true } }) },
        getProfile: {
          useQuery: () => ({
            data: {
              affinity: 70,
              tier: 3,
              trend: [],
              mbti: { letters: 'ENFP', dims: [], heuristic: true },
              radar: [
                { axis: '主动', value: 50 },
                { axis: '回应', value: 70 },
                { axis: '表达', value: 65 },
                { axis: '倾听', value: 60 },
                { axis: '分享', value: 80 },
              ],
              topics: [{ topic: '学习', count: 5 }],
              sampled: 8,
              analyzedSamples: 2,
              engine: 'heuristic',
            },
            isLoading: false,
            refetch: vi.fn(),
          }),
        },
      },
      // `withQQAccountScope` 要拿到当前数据源才渲染资料卡上的 QQ 操作入口。
      getAccountConfig: { useQuery: () => ({ data: { uin: '10001', configId: 'source-a' } }) },
      contactMetrics: {
        snapshot: { useQuery: () => ({ data: { rows: {} } }) },
        groupFriendSources: { useQuery: () => ({ data: undefined }) },
        changed: { useSubscription: () => undefined },
      },
      getGroupAlbumAccessState: {
        useQuery: () => ({ data: { qqOnline: true }, isLoading: false }),
      },
      qqWrite: {
        memberDetails: { useQuery: () => ({ data: undefined, refetch: vi.fn() }) },
        groupMemberMute: { useMutation: () => ({ mutateAsync: vi.fn() }) },
        friendClue: { useQuery: () => ({ data: undefined, isFetching: false }) },
        commonRelationships: {
          useQuery: () => ({
            data: { friendCount: 0, groups: [{ groupCode: '10002', name: '合成共同群' }] },
            isLoading: false,
            isFetching: false,
          }),
        },
      },
      dressup: {
        peerStats: { useQuery: () => ({ data: undefined, isLoading: false }) },
        peerHome: { useQuery: () => ({ data: undefined, isLoading: false }) },
        peerQqShow: { useQuery: () => ({ data: undefined, isLoading: false }) },
      },
      mutualMark: {
        get: {
          useQuery: () => ({
            isSuccess: true,
            isLoading: false,
            data: {
              categories: [
                {
                  id: 'fixture',
                  name: '合成标识',
                  marks: [
                    {
                      id: 'fixture',
                      name: '测试标识',
                      intro: '',
                      level: 1,
                      levels: [{ level: 1, name: '测试等级', threshold: 1, desc: '测试条件' }],
                      iconUrl: '',
                      iconFormat: '',
                    },
                  ],
                },
              ],
            },
          }),
        },
      },
    },
  },
}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const contactFixture: Contact = {
  id: 'u_fixture',
  isFriend: true,
  identityLabel: 'QQ',
  identityValue: '10003',
  username: 'fixture',
  displayName: '合成好友',
  avatarUrl: null,
  createdAt: '2024-03-05T08:00:00+08:00',
  signature: '合成的好友签名。保持好奇，也认真生活。',
  nick: '合成昵称',
  categoryName: '同学',
  qid: 'fixture-qid',
  age: 21,
  gender: 1,
  birthMonth: 6,
  birthDay: 15,
  intimacy: 120,
  onlineStatus: '在线',
  extInfo: {
    interactMarks: [],
    privileges: [
      { bizId: 1, opened: true, level: 3, iconUrl: 'https://fixture.invalid/privilege.png' },
    ],
    school: '合成大学',
    city: '合成城市',
    interests: ['摄影', '音乐', '阅读'],
    album: [
      {
        photoId: 'fixture-photo',
        urls: [
          { size: 3, url: 'https://fixture.invalid/photo.png' },
          { size: 2, url: 'https://fixture.invalid/photo-full.png' },
        ],
      },
    ],
  },
};
const groupFixture = {
  id: 'group-fixture',
  type: 'group',
  otherUser: null,
  group: {
    id: 'group-fixture',
    name: '合成群聊',
    identityLabel: '群号',
    identityValue: '10002',
    avatarUrl: null,
    announcement: '合成群公告',
    description: '合成群简介',
    memberCount: 28,
    maxMemberCount: 200,
    createTime: '2024-03-05T08:00:00+08:00',
    labels: '学习交流',
    entranceQ: '合成的入群问题',
    role: 'member',
  },
  members: Array.from({ length: 14 }, (_, index) => ({
    id: `u_fixture_${index}`,
    uin: String(20000 + index),
    identityLabel: 'QQ',
    identityValue: String(20000 + index),
    username: `fixture_${index}`,
    displayName: `合成成员 ${index + 1}`,
    avatarUrl: null,
    role: index === 0 ? 'owner' : 'member',
    joinedAt: new Date(0).toISOString(),
  })),
} as GroupConversation;

it.each([false, true])('个人身份区编号使用专用字体，名片正文=%s', (cardBody) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        h(ContactIdentity, {
          person: contactFixture,
          settings: normalizeContactCard({ visible: { uid: true, qid: true } }),
          cardBody,
        }),
      ),
    );
    expect([...host.querySelectorAll('.weq-number')].map((node) => node.textContent)).toEqual([
      contactFixture.identityValue,
      contactFixture.qid,
      contactFixture.id,
    ]);
    expect(host.querySelector('.weq-profile-name.weq-number')).toBeNull();
    expect(host.querySelector('.weq-profile-data-label.weq-number')).toBeNull();
    for (const label of ['QQ', 'QID', 'UID']) {
      const actionLabel = label === 'QQ' && !cardBody ? 'QQ 号码' : label;
      const button = host.querySelector(`[aria-label="复制 ${actionLabel}"]`);
      expect(button).not.toBeNull();
      // 专用字体在值容器或按钮内的值元素上，不受按钮 font: inherit 覆盖。
      expect(button?.closest('.weq-number') ?? button?.querySelector('.weq-number')).not.toBeNull();
    }
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each([false, true])('联系人名片以真实昵称为主标题并保留备注，内嵌=%s', (embedded) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        h(ContactProfileDialog, {
          contact: { ...contactFixture, remark: '好友备注', displayName: '好友备注' },
          embedded,
          onClose: vi.fn(),
        }),
      ),
    );
    expect(document.querySelector('.weq-profile-name')?.textContent).toBe(contactFixture.nick);
    // 备注是身份区下的独立属性行，不再塞进标题块。
    expect(document.querySelector('.weq-profile-heading')?.textContent).not.toContain('好友备注');
    expect(
      document.querySelector('.weq-profile-identity-remark .weq-profile-data-value')?.textContent,
    ).toBe('好友备注');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('联系人昵称缺失时不将备注当作昵称', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        h(ContactProfileDialog, {
          contact: { ...contactFixture, nick: ' ', remark: '好友备注', displayName: '好友备注' },
          onClose: vi.fn(),
        }),
      ),
    );
    expect(document.querySelector('.weq-profile-name')?.textContent).toBe(
      contactFixture.identityValue,
    );
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each([false, true])('群名片以群名为主标题，备注单独成行，内嵌=%s', (embedded) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        h(GroupProfileDialog, {
          conversation: { ...groupFixture, group: { ...groupFixture.group, remark: '群备注' } },
          embedded,
          onClose: vi.fn(),
        }),
      ),
    );
    expect(document.querySelector('.weq-profile-name')?.textContent).toBe(groupFixture.group.name);
    expect(
      document.querySelector('.weq-profile-identity-remark .weq-profile-data-value')?.textContent,
    ).toBe('群备注');
    expect(document.querySelector('[aria-label="群资料"]')?.textContent).toContain('群备注');
    expect(
      document.querySelector('[aria-label="复制 群号"]')?.closest('.weq-number')?.textContent,
    ).toBe(groupFixture.group.identityValue);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each([false, true])('共同群查看消息关闭列表及浮层好友名片，内嵌=%s', async (embedded) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const navigate = vi.fn();
  const close = vi.fn();
  function Fixture() {
    const [open, setOpen] = useState(true);
    return h(
      ChatNavigationContext.Provider,
      { value: navigate },
      open
        ? h(ContactProfileDialog, {
            contact: contactFixture,
            embedded,
            onClose: () => {
              close();
              setOpen(false);
            },
          })
        : null,
    );
  }
  try {
    act(() => root.render(h(Fixture)));
    if (embedded) act(() => sectionButton(host, '与我的关系').click());
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="查看共同群列表"]')!.click());
    act(() =>
      document.querySelector<HTMLButtonElement>('[aria-label="查看 合成共同群 的群名片"]')!.click(),
    );
    await act(async () => vi.dynamicImportSettled());
    const entry = [
      ...document.querySelectorAll<HTMLButtonElement>('[aria-label="群资料"] button'),
    ].find((button) => button.textContent === '查看消息')!;
    expect(entry).toBeDefined();
    act(() => entry.click());
    expect(navigate).toHaveBeenCalledWith({
      kind: 'group',
      conversation: expect.objectContaining({ id: '10002', type: 'group' }),
    });
    expect(close).toHaveBeenCalledTimes(embedded ? 0 : 1);
    expect(document.querySelector('.weq-common-groups-dialog')).toBeNull();
    expect(document.querySelector('[aria-label="群资料"]')).toBeNull();
    expect(document.querySelectorAll('.weq-overlay-layer')).toHaveLength(0);
    expect(host.querySelector('.weq-contact-profile-v2') !== null).toBe(embedded);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each(['friend', 'group'] as const)(
  '联系人页内嵌 %s 资料，保留语义化关闭入口且不创建浮层',
  (kind) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const close = vi.fn();
    try {
      act(() =>
        root.render(
          h(
            ChatNavigationContext.Provider,
            { value: vi.fn() },
            h(
              QzoneNavigationContext.Provider,
              { value: vi.fn() },
              kind === 'friend'
                ? h(ContactProfileDialog, {
                    contact: contactFixture,
                    embedded: true,
                    onClose: close,
                  })
                : h(GroupProfileDialog, {
                    conversation: groupFixture,
                    embedded: true,
                    onClose: close,
                    details: h(GroupInfoPanel, {
                      conversation: groupFixture,
                      onOpenAnnouncements: vi.fn(),
                      onOpenAlbums: vi.fn(),
                      onOpenFiles: vi.fn(),
                      onOpenEssence: vi.fn(),
                    }),
                  }),
            ),
          ),
        ),
      );
      expect(host.querySelector('[role="region"]')?.getAttribute('aria-label')).toBe(
        kind === 'friend' ? '联系人资料' : '群资料',
      );
      expect(document.querySelector('.weq-overlay-layer')).toBeNull();
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      expect(host.querySelector('.weq-profile-close')).toBeNull();
      expect(host.querySelector('.weq-profile-hero')).not.toBeNull();
      if (kind === 'friend') {
        expect(host.querySelector('.weq-profile-workspace')).not.toBeNull();
        expect(sectionButton(host, '与我的关系')).toBeDefined();
        expect(host.querySelector('[aria-label="个人资料"]')?.textContent).not.toContain('亲密度');
        act(() => sectionButton(host, '与我的关系').click());
        expect(host.querySelector('[aria-label="与我的关系"]')?.textContent).toContain('亲密度');
      } else {
        expect(host.querySelectorAll('.weq-group-preview-avatars button')).toHaveLength(0);
        expect(host.querySelector('.weq-group-profile-information')).not.toBeNull();
        expect(host.querySelector('.weq-group-profile-members')).not.toBeNull();
        expect(host.querySelector('[aria-label="查看群文件"]')).toBeNull();
        expect(host.querySelector('.weq-profile-directory')).toBeNull();
      }
      // 联系人与群的页头共用 ProfilePageHeader，关闭按钮 aria-label 为「关闭资料 / 关闭群资料」。
      const entry = host.querySelector<HTMLButtonElement>('button[aria-label^="关闭"]')!;
      expect(entry).not.toBeNull();
      act(() => entry.click());
      expect(close).toHaveBeenCalledOnce();

      const output = process.env.WEQ_CONTACT_LAYOUT_DIR;
      if (output) {
        mkdirSync(output, { recursive: true });
        const templateStyles = [
          'base.css',
          'sidebar.css',
          'chat.css',
          'modals.css',
          'screens.css',
          'responsive.css',
        ]
          .map((file) => readFileSync(resolve('src/renderer/src/im-template/styles', file), 'utf8'))
          .join('\n');
        const styles =
          templateStyles +
          [
            'index.css',
            'appearance.css',
            'conversation-actions.css',
            'group-sidebar-sections.css',
            'group-message-badge.css',
            'segmented-control.css',
            'intent-sense.css',
            'contact-profile.css',
          ]
            .map((file) => readFileSync(resolve('src/renderer/src/styles', file), 'utf8'))
            .join('\n');
        writeFileSync(
          resolve(output, `${kind}.html`),
          `<!doctype html><html data-theme="light"><meta charset="utf-8"><style>${styles}</style><style>*,*::before,*::after{box-sizing:border-box}html,body{margin:0;height:100%;font-family:system-ui}#fixture{height:100%;width:100%;background:var(--weq-chat-bg);}</style><body><main id="fixture">${host.innerHTML}</main></body></html>`,
        );
        if (kind === 'friend') {
          for (const [tab, label] of [
            ['personality', '个性主页'],
            ['marks', '互动标识'],
            ['portrait', '互动画像'],
          ]) {
            const entry = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
              (button) => button.textContent?.includes(label!),
            )!;
            act(() => entry.click());
            expect(document.querySelector('.weq-overlay-layer')).toBeNull();
            writeFileSync(
              resolve(output, `friend-${tab}.html`),
              `<!doctype html><html data-theme="light"><meta charset="utf-8"><style>${styles}</style><style>*,*::before,*::after{box-sizing:border-box}html,body{margin:0;height:100%;font-family:system-ui}#fixture{height:100%;width:100%;background:var(--weq-chat-bg);}</style><body><main id="fixture">${host.innerHTML}</main></body></html>`,
            );
          }
        }
      }
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  },
);

it.each([false, true])('好友资料的私聊操作使用当前对象，内嵌=%s', (embedded) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const open = vi.fn();
  const close = vi.fn();
  try {
    act(() =>
      root.render(
        h(
          ChatNavigationContext.Provider,
          { value: open },
          h(ContactProfileDialog, { contact: contactFixture, embedded, onClose: close }),
        ),
      ),
    );
    const entry = [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      button.textContent?.includes('打开会话'),
    )!;
    expect(entry).toBeDefined();
    act(() => entry.click());
    expect(open).toHaveBeenCalledWith({
      kind: 'direct',
      user: expect.objectContaining({
        ...contactFixture,
        avatarUrl: avatarFromUin(contactFixture.identityValue),
      }),
    });
    expect(close).toHaveBeenCalledTimes(embedded ? 0 : 1);
    expect(document.querySelector('.weq-profile-workspace') !== null).toBe(embedded);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each(['资料', '个性主页'] as const)('联系人%s跳转空间不清除当前详情', (tab) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const open = vi.fn();
  const close = vi.fn();
  try {
    act(() =>
      root.render(
        h(
          QzoneNavigationContext.Provider,
          { value: open },
          h(ContactProfileDialog, { contact: contactFixture, embedded: true, onClose: close }),
        ),
      ),
    );
    if (tab === '个性主页') {
      act(() =>
        [...host.querySelectorAll<HTMLButtonElement>('.weq-profile-directory button')]
          .find((button) => button.textContent?.includes('个性展示'))!
          .click(),
      );
    }
    act(() =>
      [...host.querySelectorAll<HTMLButtonElement>('button')]
        .filter((button) => button.textContent?.includes('查看空间'))
        .at(-1)!
        .click(),
    );
    expect(open).toHaveBeenCalledWith(contactFixture.identityValue, contactFixture.nick);
    expect(close).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each([true, false])('群资料 embedded=%s 提供统一消息操作并原位预览和返回资料', (embedded) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const open = vi.fn();
  const close = vi.fn();
  const preview = vi.fn();
  function Harness() {
    const [previewing, setPreviewing] = useState(false);
    return h(
      ChatNavigationContext.Provider,
      { value: open },
      h(
        GroupMessagePreviewContext.Provider,
        {
          value: {
            open: (conversation) => {
              preview(conversation);
              setPreviewing(true);
            },
            close: () => setPreviewing(false),
            conversationId: previewing ? groupFixture.id : null,
            content: previewing
              ? h('section', { 'aria-label': '合成群消息预览' }, [
                  h('button', { key: 'back', onClick: () => setPreviewing(false) }, '返回资料'),
                  '合成群消息',
                ])
              : null,
          },
        },
        h(GroupProfileDialog, {
          embedded,
          conversation: groupFixture,
          details: h('section', { 'aria-label': '合成群详情' }, '群资料内容'),
          onClose: close,
        }),
      ),
    );
  }
  const button = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('[aria-label="群资料"] button')].find(
      (item) => item.textContent === label,
    )!;
  try {
    act(() => root.render(h(Harness)));
    expect(button(embedded ? '打开会话' : '查看消息')).toBeDefined();
    act(() => button('预览消息').click());
    expect(preview).toHaveBeenCalledWith(groupFixture);
    expect(document.querySelector('[aria-label="合成群消息预览"]')).not.toBeNull();
    expect(document.querySelector('.is-previewing-chat')).not.toBeNull();
    expect(document.querySelector('[aria-label="合成群详情"]')).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    act(() => button('返回资料').click());
    expect(document.querySelector('.is-previewing-chat')).toBeNull();
    if (embedded) expect(host.querySelector('.weq-group-profile-columns')).not.toBeNull();
    act(() => button(embedded ? '打开会话' : '查看消息').click());
    expect(open).toHaveBeenCalledWith({ kind: 'group', conversation: groupFixture });
    expect(close).toHaveBeenCalledTimes(embedded ? 0 : 1);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('联系人好友操作可在原位预览消息并返回资料，不触发聊天导航或群交集', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const open = vi.fn();
  const close = vi.fn();
  const preview = vi.fn();
  const previewClose = vi.fn();
  const render = (previewContent?: ReturnType<typeof h>) =>
    act(() =>
      root.render(
        h(
          ChatNavigationContext.Provider,
          { value: open },
          h(
            GroupSpeechPreviewContext.Provider,
            { value: { open: vi.fn(), close: previewClose } },
            h(ContactProfileDialog, {
              contact: contactFixture,
              embedded: true,
              onClose: close,
              onPreviewChat: preview,
              previewContent,
            }),
          ),
        ),
      ),
    );
  try {
    render();
    const entry = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === '预览消息',
    );
    expect(entry).toBeDefined();
    act(() => entry!.click());
    expect(preview).toHaveBeenCalledWith(
      expect.objectContaining({
        ...contactFixture,
        avatarUrl: avatarFromUin(contactFixture.identityValue),
      }),
    );
    render(h('section', { 'aria-label': '合成私聊预览' }, '合成消息'));
    expect(host.querySelector('[aria-label="合成私聊预览"]')).not.toBeNull();
    expect(host.querySelector('.weq-contact-profile-content.is-previewing-chat')).not.toBeNull();
    expect(host.querySelector('.weq-profile-page-header')).toBeNull();
    expect(host.querySelector('.weq-contact-workspace')).toBeNull();
    expect(document.querySelector('.weq-overlay-layer')).toBeNull();
    act(() =>
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      ),
    );
    expect(previewClose).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    render();
    expect(host.querySelector('.weq-contact-profile-content.is-previewing-chat')).toBeNull();
    expect(host.querySelector('.weq-contact-workspace')).not.toBeNull();
    expect(close).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('详情切换后的空标签不自动挂载群交集，关闭后卸载，主动重开才重新挂载', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const backContact = vi.fn();
  const backGroup = vi.fn();
  function Graph() {
    const active = useTabActive();
    return h('input', {
      'aria-label': '合成关系图状态',
      'data-active': active,
      defaultValue: '初始',
    });
  }
  const render = (contactTab: 'friends' | 'groups', contactOverviewOpen = false) =>
    act(() =>
      root.render(
        h(ChatMainContent, {
          user: contactFixture,
          view: 'contacts',
          contactTab,
          contactOverviewOpen,
          relationGraphSlot: h(Graph),
          messages: [],
          loadingMessages: false,
          conversationPrefs: {},
          drafts: {},
          onBackContact: backContact,
          onBackGroup: backGroup,
          onSend: async () => undefined,
          onDraftChange: vi.fn(),
          onDraftClear: vi.fn(),
          onBackConversation: vi.fn(),
        }),
      ),
    );
  try {
    render('friends');
    expect(host.querySelector('[aria-label="合成关系图状态"]')).toBeNull();
    expect(host.querySelector('.weq-contact-reserved button')).toBeNull();
    render('groups');
    expect(host.querySelector('[aria-label="合成关系图状态"]')).toBeNull();
    expect(host.querySelector('.weq-contact-reserved button')).toBeNull();
    expect(backContact).not.toHaveBeenCalled();
    expect(backGroup).not.toHaveBeenCalled();
    render('groups', true);
    const graph = host.querySelector<HTMLInputElement>('[aria-label="合成关系图状态"]')!;
    expect(graph.dataset.active).toBe('true');
    graph.value = '保留手动布局';
    render('friends');
    expect(graph.isConnected).toBe(false);
    expect(host.querySelector('[aria-label="合成关系图状态"]')).toBeNull();
    render('friends', true);
    const reopened = host.querySelector<HTMLInputElement>('[aria-label="合成关系图状态"]')!;
    expect(reopened).not.toBe(graph);
    expect(reopened.value).toBe('初始');
    expect(reopened.dataset.active).toBe('true');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each(['friend', 'group'] as const)('小名片 %s 移除互动入口并可展开对应对象', (kind) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const open = vi.fn();
  const close = vi.fn();
  try {
    act(() =>
      root.render(
        h(
          ContactWorkspaceNavigationContext.Provider,
          { value: open },
          kind === 'friend'
            ? h(ContactProfileDialog, { contact: contactFixture, onClose: close })
            : h(GroupProfileDialog, { conversation: groupFixture, onClose: close }),
        ),
      ),
    );
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).not.toMatch(/个性主页|互动标识|互动画像/);
    act(() =>
      dialog
        .querySelector<HTMLButtonElement>(
          kind === 'friend' ? '[aria-label="打开完整资料页"]' : '[aria-label="打开完整群资料"]',
        )!
        .click(),
    );
    expect(close).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledWith(
      kind === 'friend'
        ? {
            kind: 'person',
            contact: expect.objectContaining({
              ...contactFixture,
              avatarUrl: avatarFromUin(contactFixture.identityValue),
            }),
          }
        : { kind: 'group', conversation: groupFixture },
    );
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('其他页面的群名片默认仍为浮层', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() => root.render(h(GroupProfileDialog, { conversation: groupFixture, onClose: vi.fn() })));
    expect(host.querySelector('.weq-contact-profile')).toBeNull();
    expect(
      document.querySelector('[role="dialog"][aria-label="群资料"]')?.closest('.weq-overlay-layer'),
    ).not.toBeNull();
    expect(
      document.querySelector('.weq-profile-card-controls [aria-label="关闭群资料"]'),
    ).not.toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('个性主页、互动标识与互动画像均在联系人正文内切换，不生成资料浮层', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        h(ContactProfileDialog, { contact: contactFixture, embedded: true, onClose: vi.fn() }),
      ),
    );
    for (const [label, disclosure, selector] of [
      ['个性展示', null, '.weq-profile-tags'],
      ['与我的关系', null, '.weq-contact-marks'],
      ['与我的关系', null, '.weq-contact-portrait'],
    ] as const) {
      const entry = [
        ...host.querySelectorAll<HTMLButtonElement>('.weq-profile-directory button'),
      ].find((button) => button.textContent?.includes(label))!;
      act(() => entry.click());
      if (disclosure)
        act(() =>
          [...host.querySelectorAll<HTMLButtonElement>('.weq-profile-disclosure-trigger')]
            .find((button) => button.textContent === disclosure)!
            .click(),
        );
      expect(host.querySelector(selector)).not.toBeNull();
      expect(document.querySelector('.weq-overlay-layer')).toBeNull();
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    }
    expect(host.textContent).toContain('仅供娱乐参考');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each([false, undefined])(
  '非好友或关系未知（%s）不开放好友互动标识，仍保留其他详情',
  (isFriend) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(ContactProfileDialog, {
            contact: { ...contactFixture, isFriend },
            embedded: true,
            onClose: vi.fn(),
          }),
        ),
      );
      act(() => sectionButton(host, '与我的关系').click());
      expect(host.querySelector('.weq-contact-marks')).toBeNull();
      expect(host.querySelector('.weq-profile-workspace')).not.toBeNull();
      expect(host.textContent).not.toContain('成为好友');
      expect(host.textContent).toContain(isFriend === false ? '非好友' : '关系待确认');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  },
);

it('UID 与 QQ 号分开判定，只有 UID 的对象仍可查看互动画像', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        h(ContactProfileDialog, {
          embedded: true,
          contact: { ...contactFixture, identityLabel: 'UID', identityValue: 'u_fixture' },
          onClose: vi.fn(),
        }),
      ),
    );
    const options = [...host.querySelectorAll<HTMLButtonElement>('.weq-profile-directory button')];
    expect(options.find((button) => button.textContent?.includes('个性主页'))).toBeUndefined();
    act(() => sectionButton(host, '与我的关系').click());
    expect(host.querySelector('.weq-contact-marks')).toBeNull();
    const disclosures = [
      ...host.querySelectorAll<HTMLButtonElement>('.weq-profile-disclosure-trigger'),
    ];
    expect(disclosures.map((button) => button.textContent?.trim())).toEqual(['历史称呼']);
    expect(host.querySelector('.weq-contact-portrait')).not.toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('资料稀疏时不渲染空的兴趣、照片与关系分栏', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        h(ContactProfileDialog, {
          embedded: true,
          onClose: vi.fn(),
          contact: {
            id: 'fixture-bot',
            kind: 'bot',
            identityLabel: 'UID',
            identityValue: 'fixture-bot',
            username: 'fixture-bot',
            displayName: '合成机器人',
            avatarUrl: null,
            createdAt: new Date(0).toISOString(),
          },
        }),
      ),
    );
    expect(host.querySelector('.weq-profile-workspace')).not.toBeNull();
    expect(host.querySelector('.weq-contact-secondary')).toBeNull();
    expect(host.querySelector('.weq-profile-album')).toBeNull();
    expect(host.querySelector('.weq-profile-interests')).toBeNull();
    expect(host.querySelector('[aria-label="个性签名"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('联系人互动标识内可打开等级浮层，Escape 只关闭等级', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(120, 120, 240, 120),
  );
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const close = vi.fn();
  const contact: Contact = {
    id: 'fixture',
    isFriend: true,
    identityLabel: 'QQ',
    identityValue: '10002',
    username: 'fixture',
    displayName: '合成好友',
    createdAt: new Date(0).toISOString(),
  };
  try {
    act(() => root.render(h(ContactProfileDialog, { contact, embedded: true, onClose: close })));
    const open = [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      button.textContent?.includes('与我的关系'),
    )!;
    act(() => open.click());
    act(() =>
      document.querySelector<HTMLButtonElement>('[aria-label="查看 测试标识 的全部等级"]')!.click(),
    );
    expect(host.querySelector('[aria-label="合成好友 的互动标识"]')).not.toBeNull();
    const layer = document
      .querySelector('[aria-label="测试标识 的等级"]')!
      .closest('.weq-overlay-layer')!;
    expect(layer.classList.contains('is-anchored-popover')).toBe(true);
    expect(document.querySelectorAll('.weq-overlay-layer')).toHaveLength(1);
    act(() =>
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })),
    );
    expect(document.querySelector('[aria-label="测试标识 的等级"]')).toBeNull();
    expect(document.querySelector('[aria-label="合成好友 的互动标识"]')).not.toBeNull();
    expect(close).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
