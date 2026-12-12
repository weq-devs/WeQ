/**
 * 群成员资料卡（`components/MemberProfileCard`）走统一浮层外壳的回归测试。
 *
 * 背景：这张卡片原先把自己的遮罩写成 inline `z-index: 90`，而模板自己的浮层是
 * 95 / 96、走 overlayStack 的那批（表情面板、媒体预览灯箱…）是 ≥1200 —— 于是卡片
 * 的遮罩压不住它们，看起来就是「遮罩遮不住」。现在外壳交给 OverlayLayer：portal 到
 * body + 层级向 overlayStack 领。
 *
 * 这里真挂一次卡片，断言它生成的浮层根节点确实在 `document.body` 下、层级确实高于
 * 所有写死的静态值、且点遮罩能关 —— 「ref / portal / 层级有没有真的接上」这类问题
 * 纯读代码看不出来。
 */

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const preferences = vi.hoisted(() => ({
  friendClue: false,
  extraDetails: false,
  uid: false,
  occupation: false,
  memberDetails: null as Record<string, unknown> | null,
  sportsData: undefined as { targetUin: string; steps: number; wording: string } | undefined,
  visible: {} as Partial<Record<ContactCardContent, boolean>>,
  order: undefined as ContactCardField[] | undefined,
}));

// 卡片会拉 tRPC 补全陌生人资料 —— 单测不建 ipc 链接，给个死数据桩。
vi.mock('@renderer/trpc/client', () => ({
  client: {
    account: {
      getProfile: { query: async () => null },
      getProfileByUin: { query: vi.fn(async () => null) },
      getCardDisplayNames: {
        query: vi.fn(async () => {
          throw new Error('合成离线');
        }),
      },
      getBotProfile: { query: async () => null },
      conversationBoundary: { query: async () => null },
      // 资料卡 hero 头像点开 QQ 秀展柜前，会先查一次「当前形象」用来标 #N。
      // 单测里给「没有 QQ 秀」；展柜本身不挂载，与本文件的断言无关。
      dressup: {
        peerQqShow: { query: async () => ({ hasShow: false, url: '' }) },
        peerHome: { query: async () => ({}) },
      },
    },
  },
  // 卡片底部的「互动画像」入口会读意图感知状态；这里给一个「未开启」的桩，
  // 入口不渲染，也就不会把画像 Dialog 的依赖链拖进来。
  trpc: {
    bootstrap: {
      getSettings: {
        useQuery: () => ({
          data: {
            contactCard: {
              order: preferences.order,
              visible: {
                friendClue: preferences.friendClue,
                uid: preferences.uid,
                occupation: preferences.occupation,
                ...preferences.visible,
              },
            },
          },
        }),
      },
    },
    useUtils: () => ({}),
    account: {
      getOnlineStatus: { useQuery: () => ({ data: undefined }) },
      getAccountConfig: { useQuery: () => ({ data: { uin: '10001', configId: 'source' } }) },
      getGroupAlbumAccessState: { useQuery: () => ({ data: undefined }) },
      qqWrite: {
        selfProfile: {
          useMutation: () => ({ mutateAsync: vi.fn(async () => ({ state: 'confirmed' })) }),
        },
        selfState: { useQuery: () => ({ refetch: async () => ({ data: undefined }) }) },
        memberDetails: { useQuery: () => ({ data: preferences.memberDetails }) },
        groupMemberMute: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      },
      profileExtras: {
        sports: {
          useQuery: () => ({
            data: preferences.sportsData,
            isFetching: false,
            error: null,
            refetch: vi.fn(async () => ({ data: preferences.sportsData })),
          }),
        },
        region: { useQuery: () => ({ data: undefined }) },
        educationHistory: { useQuery: () => ({ data: undefined }) },
        energy: { useQuery: () => ({ data: undefined }) },
        signatureHistory: {
          useInfiniteQuery: vi.fn((input: { uin: string }) => ({
            data: {
              pages: [
                {
                  targetUin: input.uin,
                  items: [],
                  hasMore: false,
                  nextCursor: null,
                  paginationError: null,
                },
              ],
            },
            isFetching: false,
            error: null,
            hasNextPage: false,
          })),
        },
        details: {
          useQuery: () => ({
            data: preferences.extraDetails
              ? {
                  targetUin: '10001',
                  company: '合成公司',
                  personalDescription: '第一行说明\n第二行说明',
                  email: 'fixture@example.invalid',
                  errors: {},
                }
              : undefined,
          }),
        },
        personalityLabels: { useQuery: () => ({ data: undefined }) },
      },
      dressup: { peerStats: { useQuery: () => ({ data: undefined, isLoading: false }) } },
      intentSense: {
        getProfile: {
          useQuery: () => ({ data: undefined, isLoading: false }),
        },
        getStatus: {
          useQuery: () => ({ data: undefined }),
        },
      },
    },
  },
}));
vi.mock('@renderer/hooks/useQQWriteSession', () => ({
  useQQWriteSession: () => ({
    available: true,
    binding: { expectedAccountUin: '10001', expectedAccountConfigId: 'source' },
  }),
}));
vi.mock('@renderer/im-template/template/clipboard', () => ({
  copyTextToClipboard: vi.fn(async () => true),
}));

// 卡片底部的三个「从卡片里再打开」的灯箱与本次断言无关，换成空壳避免把
// 个性主页 / 聊天分析那一整条依赖链拖进单测。
vi.mock('@renderer/components/PersonalityHomeDialog', () => ({
  PersonalityHomeDialog: vi.fn(() => null),
}));
vi.mock('@renderer/components/MutualMarkDialog', () => ({ MutualMarkDialog: () => null }));
vi.mock('@renderer/components/MemberAnalyticsDialog', () => ({
  MemberAnalyticsDialog: vi.fn(() => null),
}));
vi.mock('@renderer/components/qq-actions/CommonRelationships', () => ({
  CommonRelationships: ({ onNavigate }: { onNavigate?: () => void }) =>
    createElement('button', { 'aria-label': '合成共同群跳转', onClick: onNavigate }),
}));
vi.mock('@renderer/components/qq-actions/FriendClue', () => ({
  FriendClue: ({ uid }: { uid: string }) => createElement('div', { 'data-friend-clue': uid }),
}));
vi.mock('@renderer/components/QQGroupMemberControls', () => ({
  QQGroupMemberControls: () => createElement('div', { 'data-member-editor': true }),
}));

import { MemberProfileCard } from '@renderer/components/MemberProfileCard';
import { MemberAnalyticsDialog } from '@renderer/components/MemberAnalyticsDialog';
import type { User } from '@renderer/im-template/template/types';
import { cachedAvatarUrl } from '@renderer/lib/avatarCache';
import { avatarFromUin } from '@renderer/lib/avatarResolver';
import {
  ContactWorkspaceNavigationContext,
  profileTargetUser,
} from '@renderer/lib/profileNavigation';
import { client, trpc } from '@renderer/trpc/client';
import { copyTextToClipboard } from '@renderer/im-template/template/clipboard';
import { contactCardFieldGroup } from '../src/renderer/src/lib/contactCardSections';
import {
  ContactContent,
  ContactIdentity,
} from '@renderer/components/contactProfile/ContactContent';
import {
  DEFAULT_CONTACT_CARD,
  type ContactCardContent,
  type ContactCardField,
} from '@weq/service/contact-card';
import {
  RelationshipDirectoryContext,
  type RelationshipDirectory,
} from '@renderer/lib/contactRelationship';

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

/** overlayStack 的 BASE 之下、写死 z-index 的都在这一档以内。 */
const STATIC_CSS_CEILING = 1200;

const roots: Root[] = [];
const hosts: HTMLDivElement[] = [];
const expandContact = vi.fn();

const MEMBER = {
  id: 'u_fixture',
  identityLabel: 'QQ',
  identityValue: '10001',
  username: 'tester',
  displayName: '测试用户',
  avatarUrl: null,
};

async function mountCard(
  onClose: () => void,
  anchor = { x: 120, y: 120 },
  member: User = MEMBER,
  groupCode?: string,
  directory: RelationshipDirectory | null = null,
): Promise<void> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(
          RelationshipDirectoryContext.Provider,
          { value: directory },
          createElement(
            ContactWorkspaceNavigationContext.Provider,
            { value: expandContact },
            createElement(MemberProfileCard, {
              member,
              anchor,
              onClose,
              groupCode,
            }),
          ),
        ),
      ),
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  roots.push(root);
  hosts.push(host);
}

/** 卡片生成的浮层根节点。 */
function layer(): HTMLElement {
  const el = document.querySelector('body > .weq-overlay-layer');
  if (!el) throw new Error('没找到 body 下的浮层根节点 —— 卡片没走 OverlayLayer？');
  return el as HTMLElement;
}

describe('群成员资料卡浮层', () => {
  it('放大按钮进入同一联系人的完整资料页并先关闭名片', async () => {
    const close = vi.fn();
    await mountCard(close, undefined, { ...MEMBER, nick: '放大查看的联系人' });
    const expand = layer().querySelector<HTMLButtonElement>('[aria-label="打开完整资料页"]');
    expect(expand?.title).toBe('打开完整资料页');
    expect(expand?.querySelector('svg')).not.toBeNull();
    await act(async () => expand!.click());
    expect(expandContact).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'person',
        contact: expect.objectContaining({ id: MEMBER.id, nick: '放大查看的联系人' }),
      }),
    );
    expect(close).toHaveBeenCalledOnce();
    expect(close.mock.invocationCallOrder[0]).toBeLessThan(
      expandContact.mock.invocationCallOrder[0],
    );
  });
  it('本地合成会话不展示没有目标资料页的放大按钮', async () => {
    await mountCard(() => {}, undefined, { ...MEMBER, clone: true });
    expect(layer().querySelector('[aria-label="打开完整资料页"]')).toBeNull();
  });
  it('签名正文在原名片旁打开无遮罩历史，选中文字不触发也不复制', async () => {
    const close = vi.fn();
    await mountCard(close, undefined, { ...MEMBER, signature: '可以点击的合成签名' });
    const signature = layer().querySelector<HTMLButtonElement>('.weq-contact-signature-text');
    expect(signature?.textContent).toBe('可以点击的合成签名');
    const selection = document.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(signature!);
    selection.addRange(range);
    await act(async () => signature!.click());
    expect(expandContact).not.toHaveBeenCalled();
    expect(document.querySelector('.weq-extras-dialog')).toBeNull();
    selection.removeAllRanges();
    await act(async () => signature!.click());
    const historyTrigger = layer().querySelector<HTMLButtonElement>('[aria-label="查看个性签名"]')!;
    expect(historyTrigger).toBe(signature);
    expect(expandContact).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(layer().querySelector('.weq-member-pop')).not.toBeNull();
    expect(document.querySelector('[aria-modal="true"]')).toBeNull();
    const history = document.querySelector('.weq-extras-dialog')!;
    expect(history.parentElement?.classList.contains('is-anchored-popover')).toBe(true);
    expect(historyTrigger.getAttribute('aria-haspopup')).toBe('dialog');
    expect(historyTrigger.getAttribute('aria-expanded')).toBe('true');
    expect(trpc.account.profileExtras.signatureHistory.useInfiniteQuery).toHaveBeenLastCalledWith(
      expect.objectContaining({ uin: MEMBER.identityValue }),
      expect.objectContaining({ enabled: true }),
    );
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    expect(document.querySelector('.weq-extras-dialog')).toBeNull();
    expect(close).not.toHaveBeenCalled();
    expect(historyTrigger.getAttribute('aria-expanded')).toBe('false');
  });
  it('没有备注时添加备注仍位于备注行，不再查询或展示扩展备注资料', async () => {
    await mountCard(() => {}, undefined, { ...MEMBER, isFriend: true });
    const remarks = layer().querySelector('.weq-contact-remarks')!;
    expect(remarks.querySelector('.weq-profile-identity-remark')?.textContent).toBe('备注添加备注');
    expect(layer().querySelector('.weq-contact-meta')?.textContent).not.toContain('添加备注');
    expect(
      [...remarks.querySelectorAll('.weq-profile-data-label')].map((el) => el.textContent),
    ).toEqual(['备注']);
    expect(layer().textContent).not.toContain('我的备注资料');
    expect(layer().textContent).not.toContain('不是好友公开资料');
    expect(
      remarks.parentElement?.nextElementSibling?.classList.contains('weq-contact-sections'),
    ).toBe(true);
  });
  it('已有好友备注仍独立展示，不附带扩展备注字段', async () => {
    await mountCard(() => {}, undefined, { ...MEMBER, isFriend: true, remark: '好友备注' });
    const remarks = layer().querySelector('.weq-contact-remarks')!;
    expect(
      [...remarks.querySelectorAll('.weq-profile-data-label')].map((el) => el.textContent),
    ).toEqual(['备注']);
    expect(remarks.textContent).toBe('备注好友备注');
  });
  it.each([true, false])('好友分组与好友关系独立显示，分组开启：%s', async (category) => {
    preferences.visible = { category, friendRelationship: !category };
    await mountCard(() => {}, undefined, { ...MEMBER, nick: '合成昵称' }, undefined, {
      friends: new Map([[MEMBER.id, { categoryName: '合成分组' }]]),
      friendsComplete: true,
      groups: new Map(),
    });
    const identity = layer().querySelector('.weq-contact-identity');
    expect(identity?.textContent?.includes('合成分组')).toBe(category);
    expect(identity?.textContent?.includes('我的好友')).toBe(!category);
  });
  it('隐藏名片身份字段后仍能展开完整资料', async () => {
    preferences.visible = {
      avatar: false,
      nickname: false,
      remark: false,
      qqNumber: false,
      accountIdentity: false,
    };
    await mountCard(() => {}, undefined, {
      ...MEMBER,
      nick: '合成昵称',
      kind: 'bot',
      remark: '合成备注',
    });
    expect(layer().querySelector('[aria-label="查看头像"]')).toBeNull();
    expect(layer().querySelector('[aria-label="复制 QQ 号码"]')).toBeNull();
    expect(layer().querySelector('.weq-contact-identity')?.textContent).not.toContain('合成昵称');
    expect(layer().querySelector('.weq-contact-identity')?.textContent).not.toContain('机器人');
    expect(layer().querySelector('.weq-contact-remarks')).toBeNull();
    await act(async () =>
      layer().querySelector<HTMLButtonElement>('[aria-label="打开完整资料页"]')!.click(),
    );
    expect(expandContact).toHaveBeenLastCalledWith(
      expect.objectContaining({ contact: expect.objectContaining({ nick: '合成昵称' }) }),
    );
  });
  it('隐藏 QQ 号后，缺昵称时也不拿 QQ 号当标题', async () => {
    preferences.visible = { qqNumber: false };
    await mountCard(() => {});
    expect(layer().querySelector('.weq-profile-name')?.textContent).toBe('联系人');
  });
  it('公司、个人说明和邮箱直接展示在个人资料，不再保留详细资料跳转', async () => {
    preferences.extraDetails = true;
    preferences.visible = { company: true, description: true, email: true };
    await mountCard(() => {});
    for (const [field, text] of [
      ['company', '合成公司'],
      ['description', '第一行说明\n第二行说明'],
      ['email', 'fixture@example.invalid'],
    ]) {
      const row = layer().querySelector(`[data-profile-field="${field}"]`)!;
      expect(row.textContent).toContain(text);
      expect(row.closest('section')?.querySelector('h3')?.textContent).toBe('个人资料');
    }
    // 描述保持纯文本，邮箱显式提供点击复制，不新增图标。
    for (const field of ['company', 'description', 'email']) {
      const scope = layer().querySelector(`[data-profile-field="${field}"]`)!;
      const actions = [...scope.querySelectorAll('button')];
      expect(actions.some((el) => /查看|详细资料/.test(el.textContent ?? ''))).toBe(false);
      expect(actions.some((el) => el.getAttribute('aria-label')?.startsWith('复制'))).toBe(
        field === 'email',
      );
    }
    expect(layer().querySelector('.weq-contact-clamp')).toBeNull();
    expect(
      [...layer().querySelectorAll('button')].some((el) => el.textContent === '详细资料'),
    ).toBe(false);
  });
  it('职业与公司各占一行，不合并为单个字段', async () => {
    preferences.occupation = true;
    preferences.extraDetails = true;
    preferences.visible = { company: true };
    await mountCard(() => {}, undefined, {
      ...MEMBER,
      extInfo: { occupation: 1, interests: [], privileges: [], interactMarks: [], album: [] },
    });
    const occupation = layer().querySelector(
      '[data-profile-field="occupation"] .weq-profile-data-row',
    )!;
    const company = layer().querySelector('[data-profile-field="company"] .weq-profile-data-row')!;
    expect(occupation.querySelector('.weq-profile-data-label')?.textContent).toBe('职业');
    expect(company.querySelector('.weq-profile-data-label')?.textContent).toBe('公司');
    expect(occupation).not.toBe(company);
    expect(occupation.closest('section')).toBe(company.closest('section'));
  });
  it('群名紧随群内资料标题，群内分区与基本信息使用同一个分区容器', async () => {
    preferences.visible = { company: true };
    await mountCard(() => {}, undefined, {
      ...MEMBER,
      profileContext: { groupCode: '20001', groupName: '合成群', member: { role: 'member' } },
    } as User);
    const heading = [...layer().querySelectorAll('h3')].find((el) =>
      el.textContent?.startsWith('群内资料'),
    )!;
    expect(heading.textContent).toBe('群内资料 · 合成群');
    expect(heading.parentElement?.querySelector('.weq-profile-section-note')).toBeNull();
    const container = heading.closest('section')?.parentElement;
    expect(container?.classList.contains('weq-contact-sections')).toBe(true);
    expect(container?.querySelector('[data-profile-field="company"]')).not.toBeNull();
    // 名片优先展示当前群内资料，不改变完整资料页的分页顺序。
    const titles = [...(container?.querySelectorAll('.weq-profile-subtitle') ?? [])].map(
      (node) => node.textContent,
    );
    expect(titles[0]).toBe('群内资料 · 合成群');
    expect(titles.indexOf('个人资料')).toBeGreaterThan(0);
  });
  it('身份正文默认按 QQ、备注和签名分行，状态位于昵称旁', async () => {
    await mountCard(() => {}, undefined, {
      ...MEMBER,
      remark: '合成备注',
      qid: 'synthetic-qid',
      signature: '合成签名',
      customStatus: '正在听音乐',
      birthMonth: 5,
      birthDay: 12,
    });
    const body = layer().querySelector('.weq-contact-identity-body')!;
    expect(
      [...body.querySelectorAll('.weq-profile-data-label')].map((el) => el.textContent),
    ).toEqual(['QQ', '备注', '个性签名']);
    expect(body.textContent).not.toContain('synthetic-qid');
    expect(body.textContent).toContain('10001');
    expect(layer().querySelector('.weq-contact-meta:has(.weq-contact-number)')).toBeNull();
    expect(layer().querySelectorAll('.weq-contact-signature')).toHaveLength(1);
    expect(layer().querySelector('.weq-contact-title-line')?.textContent).toContain('正在听音乐');
    expect(layer().querySelector('[data-profile-field="status"]')).toBeNull();
    expect(layer().querySelector('[data-profile-field="qid"]')).toBeNull();
    expect(
      layer().querySelector('[data-profile-field="birthday"] .weq-profile-data-label svg'),
    ).toBeNull();
    expect(contactCardFieldGroup('level')).toBe('account');
  });
  it('名片身份正文按保存的顺序显示', async () => {
    preferences.visible = { qid: true };
    preferences.order = ['qid', 'signature', 'qqNumber', 'remark', 'uid'];
    await mountCard(() => {}, undefined, {
      ...MEMBER,
      qid: 'synthetic-qid',
      signature: '合成签名',
      remark: '合成备注',
    });
    const body = layer().querySelector('.weq-contact-identity-body')!;
    expect(
      [...body.querySelectorAll('.weq-profile-data-label')].map((node) => node.textContent),
    ).toEqual(['QID', '个性签名', 'QQ', '备注']);
  });
  it.each([
    ['signature', 'identity'],
    ['signatureUpdated', 'identity'],
    ['qid', 'identity'],
    ['uid', 'identity'],
    ['occupation', 'basic'],
    ['company', 'basic'],
    ['common', 'social'],
    ['friendClue', 'social'],
    ['qqShow', 'display'],
    ['labels', 'display'],
    ['photos', 'display'],
    ['level', 'account'],
    ['likes', 'account'],
    ['privileges', 'account'],
    ['energy', 'account'],
    ['botFeatures', 'bot'],
  ] as const)('名片字段 %s 归入 %s', (field, group) => {
    expect(contactCardFieldGroup(field)).toBe(group);
  });
  it.each([false, true])(
    '模式 %s 下点击 QQ 昵称复制并就地提示，拖选昵称时保留剪贴板',
    async (cardBody) => {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);
      roots.push(root);
      hosts.push(host);
      await act(async () =>
        root.render(
          createElement(
            QueryClientProvider,
            { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
            createElement(ContactIdentity, {
              person: { ...MEMBER, nick: '合成昵称', remark: '不应复制的备注' },
              cardBody,
            }),
          ),
        ),
      );
      const name = host.querySelector<HTMLButtonElement>(
        'button[aria-label="复制昵称：合成昵称"]',
      )!;
      expect(name.textContent).toBe('合成昵称');
      const selection = document.getSelection()!;
      const range = document.createRange();
      range.selectNodeContents(name);
      selection.addRange(range);
      await act(async () => name.click());
      selection.removeAllRanges();
      expect(copyTextToClipboard).not.toHaveBeenCalled();
      await act(async () => name.click());
      expect(copyTextToClipboard).toHaveBeenCalledOnce();
      expect(copyTextToClipboard).toHaveBeenCalledWith('合成昵称', document);
      expect(name.querySelector('[role="status"]')?.textContent).toBe('已复制');
      expect(host.querySelector('input')).toBeNull();
    },
  );
  it('浮层重新分区不改变完整资料页的身份区、正文与原分区', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    hosts.push(host);
    const person = {
      ...MEMBER,
      qid: 'page-qid',
      signature: '资料页原签名',
      gender: 1 as const,
      intimacy: 12,
    };
    const section = vi.fn();
    await act(async () =>
      root.render(
        createElement(
          QueryClientProvider,
          {
            client: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
          },
          createElement(ContactIdentity, { person }),
          createElement(ContactContent, {
            person,
            settings: DEFAULT_CONTACT_CARD,
            full: true,
            fields: ['signature', 'gender', 'intimacy', 'uid'],
            onSection: section,
          }),
        ),
      ),
    );
    expect(host.querySelector('.weq-contact-identity-body')).toBeNull();
    expect(host.querySelector('.weq-contact-meta:has(.weq-contact-number)')?.textContent).toContain(
      'page-qid',
    );
    expect(host.querySelector('[data-profile-field="signature"]')?.textContent).toContain(
      '资料页原签名',
    );
    // 分区名与名片统一（此前资料页叫「基本信息 / 互动与关系」，同一份数据两个名字）。
    expect([...host.querySelectorAll('h3')].map((node) => node.textContent)).toEqual([
      '个人资料',
      '与我的关系',
    ]);
    expect(host.querySelector('.weq-profile-tech')?.textContent).toContain(MEMBER.id);
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="查看个性签名"]')!.click(),
    );
    expect(document.querySelector('.weq-extras-dialog')?.parentElement?.classList).toContain(
      'is-anchored-popover',
    );
    expect(section).not.toHaveBeenCalled();
  });
  it.each(['u_fixture', 'phone:10002'])(
    '名片状态回退仍并列展示传统与自定义状态：%s',
    async (id) => {
      await mountCard(() => {}, undefined, {
        ...MEMBER,
        id,
        onlineStatus: '忙碌',
        customStatus: '正在听音乐',
      });
      expect(layer().querySelector('.weq-contact-title-line')?.textContent).toContain(
        '忙碌 · 正在听音乐',
      );
    },
  );
  it('名片回退文案已包含自定义状态时不重复展示', async () => {
    await mountCard(() => {}, undefined, {
      ...MEMBER,
      onlineStatus: '在线 - 正在听音乐',
      customStatus: '正在听音乐',
    });
    const text = layer().querySelector('.weq-contact-title-line')?.textContent || '';
    expect(text).toContain('在线 - 正在听音乐');
    expect(text.match(/正在听音乐/g)).toHaveLength(1);
  });
  it('复制提示自动消失，重复复制重新计时', async () => {
    await mountCard(() => {});
    vi.useFakeTimers();
    try {
      const copy = layer().querySelector<HTMLButtonElement>('[title="复制 QQ 号码"]')!;
      await act(async () => copy.click());
      expect(layer().textContent).toContain('已复制');
      await act(async () => vi.advanceTimersByTime(1200));
      await act(async () => copy.click());
      await act(async () => vi.advanceTimersByTime(700));
      expect(layer().textContent).toContain('已复制');
      await act(async () => vi.advanceTimersByTime(1100));
      expect(layer().textContent).not.toContain('已复制');
    } finally {
      vi.useRealTimers();
    }
  });
  it('UID 开启时独立成行且可复制，其他分区不重复', async () => {
    preferences.visible = { qid: true };
    preferences.uid = true;
    await mountCard(() => {}, undefined, { ...MEMBER, qid: 'synthetic-qid' });
    const numbers = layer().querySelector('.weq-contact-identity-body');
    expect(numbers?.textContent).toContain('10001');
    expect(numbers?.textContent).toContain('synthetic-qid');
    const uid = numbers?.querySelector<HTMLButtonElement>('[title="复制 UID"]');
    expect(uid?.textContent).toContain(MEMBER.id);
    expect(layer().querySelector('[data-profile-field="uid"]')).toBeNull();
    await act(async () => uid!.click());
    const { copyTextToClipboard } = await import('@renderer/im-template/template/clipboard');
    expect(copyTextToClipboard).toHaveBeenLastCalledWith(MEMBER.id, document);
    expect(uid?.textContent).toContain('已复制');
  });
  it('UID 默认隐藏，非 NT 身份开启后也不显示', async () => {
    await mountCard(() => {});
    expect(layer().querySelector('[title="复制 UID"]')).toBeNull();
    act(() => roots.pop()!.unmount());
    preferences.uid = true;
    await mountCard(() => {}, undefined, {
      ...MEMBER,
      id: 'phone:10002',
      identityLabel: '设备',
      identityValue: '10002',
    });
    expect(layer().querySelector('[title="复制 UID"]')).toBeNull();
  });
  it('数字设备身份不作为 QQ 号请求名片名称、QQ 秀和资料', async () => {
    const show = vi.spyOn(client.account.dressup.peerQqShow, 'query');
    const dress = vi.spyOn(client.account.dressup.peerHome, 'query');
    const profile = vi.spyOn(client.account.getProfile, 'query');
    const names = vi.spyOn(client.account.getCardDisplayNames, 'query');
    await mountCard(() => {}, undefined, {
      ...MEMBER,
      id: 'phone:10002',
      identityLabel: '设备',
      identityValue: '10002',
    });
    expect(show).not.toHaveBeenCalled();
    expect(dress).not.toHaveBeenCalled();
    expect(profile).not.toHaveBeenCalled();
    expect(names).not.toHaveBeenCalled();
    expect(layer().querySelector('[aria-label="合成共同群跳转"]')).toBeNull();
  });
  it('群内未返回或无效时间不展示 epoch 与 Invalid Date 占位', async () => {
    await mountCard(
      () => {},
      undefined,
      { ...MEMBER, joinedAt: new Date(0).toISOString(), lastSpeakAt: 'invalid' } as User,
      '20001',
    );
    expect(layer().textContent).not.toContain('1970');
    expect(layer().textContent).not.toContain('Invalid Date');
    expect(layer().textContent).not.toContain('入群时间');
    expect(layer().textContent).not.toContain('最后群发言');
  });
  it('打开名片自动补全群内资料，禁言截止紧随最后群发言；普通成员也能查看', async () => {
    preferences.visible = {
      groupLevel: true,
      joinedAt: true,
      lastSpeakAt: true,
      muteUntil: true,
      senderNameHistory: true,
    };
    preferences.memberDetails = {
      uid: MEMBER.id,
      uin: MEMBER.identityValue,
      nick: '成员昵称',
      card: '群昵称',
      adminFlag: 0,
      joinTime: 1725120000,
      lastSpeakTime: 1725217445,
      muteUntil: 1893427200,
      memberLevel: 8,
      customTitle: '合成头衔',
    };
    await mountCard(() => {}, undefined, MEMBER, '20001', {
      friends: new Map(),
      friendsComplete: true,
      groups: new Map([['20001', { listed: true, role: 'member' }]]),
    });
    const section = [...layer().querySelectorAll('.weq-profile-section-block')].find((node) =>
      node.querySelector('h3')?.textContent?.startsWith('群内资料'),
    )!;
    const labels = [...section.querySelectorAll('.weq-profile-data-label')].map(
      (node) => node.textContent,
    );
    expect(labels).toContain('入群时间');
    expect(section.textContent).toContain('Lv.8');
    expect(labels.slice(-2)).toEqual(['最后群发言', '禁言截止']);
    expect(section.querySelector('[title="解除禁言"]')).toBeNull();
    expect(section.textContent).toContain('历史称呼');
  });
  it('禁言截止、历史称呼和群身份可隐藏，最后发言仍显示', async () => {
    preferences.visible = {
      groupNickname: false,
      groupTitle: false,
      groupRole: false,
      leftGroup: false,
      lastSpeakAt: true,
      muteUntil: false,
      senderNameHistory: false,
    };
    await mountCard(
      () => {},
      undefined,
      {
        ...MEMBER,
        card: '合成群昵称',
        customTitle: '合成群头衔',
        role: 'member',
        leftGroup: true,
        muteUntil: '2060-01-01T00:00:00.000Z',
        lastSpeakAt: '2024-09-02T00:00:00.000Z',
      } as User,
      '20001',
    );
    const section = [...layer().querySelectorAll('section')].find((node) =>
      node.querySelector('h3')?.textContent?.startsWith('群内资料'),
    );
    expect(section?.textContent).toContain('最后群发言');
    for (const hidden of ['群昵称', '专属头衔', '群角色', '已退出这个群', '禁言截止', '历史称呼'])
      expect(section?.textContent).not.toContain(hidden);
  });
  it('各入口补全资料后以真实昵称为主标题，不使用备注或群昵称', async () => {
    vi.spyOn(client.account.getProfile, 'query').mockResolvedValueOnce({
      uid: MEMBER.id,
      nick: '真实昵称',
      remark: '好友备注',
    } as NonNullable<Awaited<ReturnType<typeof client.account.getProfile.query>>>);
    await mountCard(
      () => {},
      undefined,
      { ...MEMBER, nick: '旧昵称', remark: '旧备注', card: '群昵称' } as User,
      '20001',
    );
    expect(layer().querySelector('.weq-profile-name')?.textContent).toBe('真实昵称');
    expect(layer().textContent).toContain('好友备注');
    act(() => layer().querySelector<HTMLButtonElement>('[aria-label="打开完整资料页"]')!.click());
    expect(expandContact).toHaveBeenLastCalledWith(
      expect.objectContaining({ contact: expect.objectContaining({ nick: '真实昵称' }) }),
    );
  });

  it.each(['成员昵称', ''])('资料缺失时使用成员真实昵称或身份，不使用群昵称：%s', async (nick) => {
    await mountCard(() => {}, undefined, {
      ...MEMBER,
      nick,
      remark: '好友备注',
      card: '群昵称',
    } as User);
    const title = layer().querySelector('.weq-profile-name')!;
    expect(title.textContent).toBe(nick || MEMBER.identityValue);
    expect(title.getAttribute('aria-label')).toBe(nick ? `复制昵称：${nick}` : null);
  });

  it('仍在群内时保留原成员资料编辑器', async () => {
    await mountCard(() => {}, undefined, MEMBER, '20001', {
      friends: new Map(),
      friendsComplete: true,
      groups: new Map([['20001', { listed: true, role: 'member' }]]),
    });
    expect(layer().querySelector('[data-member-editor]')).not.toBeNull();
  });
  it('群外保留历史群昵称和头衔，但不挂载成员编辑器；好友关系在资料失败时仍保留', async () => {
    preferences.visible = { friendRelationship: true, groupTitle: true };
    preferences.friendClue = true;
    vi.spyOn(client.account.getProfile, 'query').mockRejectedValueOnce(new Error('合成错误'));
    await mountCard(
      () => {},
      undefined,
      { ...MEMBER, card: '历史群昵称', customTitle: '历史头衔' } as User,
      '20001',
      {
        friends: new Map([[MEMBER.id, {}]]),
        friendsComplete: true,
        groups: new Map([['20001', { listed: false }]]),
      },
    );
    expect(layer().querySelector('.weq-relationship-status')?.textContent).toBe('我的好友');
    expect(layer().textContent).toContain('历史群昵称');
    expect(layer().textContent).toContain('历史头衔');
    expect(layer().querySelector('[data-member-editor]')).toBeNull();
    expect(layer().querySelector('[data-friend-clue]')?.getAttribute('data-friend-clue')).toBe(
      MEMBER.id,
    );
  });
  it.each([true, false])('资料补全后显示明确好友关系 %s', async (isFriend) => {
    preferences.visible = { friendRelationship: true };
    preferences.friendClue = true;
    vi.spyOn(client.account.getProfile, 'query').mockResolvedValueOnce({
      uid: MEMBER.id,
      isFriend,
      friendshipKnown: true,
    } as NonNullable<Awaited<ReturnType<typeof client.account.getProfile.query>>>);
    await mountCard(() => {});
    expect(layer().querySelector('.weq-relationship-status')?.textContent).toBe(
      isFriend ? '我的好友' : '非好友',
    );
    expect(Boolean(layer().querySelector('[data-friend-clue]'))).toBe(isFriend);
  });

  it('资料读取失败显示待确认，不显示非好友', async () => {
    preferences.visible = { friendRelationship: true };
    vi.spyOn(client.account.getProfile, 'query').mockRejectedValueOnce(new Error('合成错误'));
    await mountCard(() => {});
    expect(layer().querySelector('.weq-relationship-status')?.textContent).toBe('关系待确认');
  });
  it('共同群跳转通知关闭成员名片', async () => {
    preferences.visible = { common: true };
    const close = vi.fn();
    await mountCard(close);
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="合成共同群跳转"]')!.click());
    expect(close).toHaveBeenCalledOnce();
  });
  it('仅有 UID 的 @ 等入口在资料补全后显示 QQ 头像', async () => {
    let finish!: (
      profile: NonNullable<Awaited<ReturnType<typeof client.account.getProfile.query>>>,
    ) => void;
    const byUid = vi.spyOn(client.account.getProfile, 'query').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const member = profileTargetUser({ identity: 'u_mentioned', name: '被提及的人' })!;
    await mountCard(() => {}, undefined, member);
    expect(layer().querySelector('.weq-profile-avatar img')).toBeNull();
    await act(async () =>
      finish({ uid: member.id, uin: '10009', avatarUrl: '' } as NonNullable<
        Awaited<ReturnType<typeof client.account.getProfile.query>>
      >),
    );
    expect(byUid).toHaveBeenCalledWith({
      uid: member.id,
      expectedAccountUin: '10001',
      expectedAccountConfigId: 'source',
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(layer().querySelector('.weq-profile-avatar img')?.getAttribute('src')).toBe(
      cachedAvatarUrl(avatarFromUin('10009')),
    );
  });

  it('资料只有头像地址、没有有效 QQ 号时也显示头像并修复空尺寸参数', async () => {
    const avatarUrl = 'http://qh.qlogo.cn/g?b=qq&ek=synthetic&s=';
    vi.spyOn(client.account.getProfile, 'query').mockResolvedValueOnce({
      uid: 'u_peer',
      uin: '0',
      avatarUrl,
    } as NonNullable<Awaited<ReturnType<typeof client.account.getProfile.query>>>);
    await mountCard(() => {}, undefined, profileTargetUser({ identity: 'u_peer', name: '成员' })!);
    expect(layer().querySelector('.weq-profile-avatar img')?.getAttribute('src')).toBe(
      cachedAvatarUrl(avatarUrl.replace('s=', 's=0')),
    );
  });

  it('消息头像、成员列表等入口已有头像时保留原头像', async () => {
    vi.spyOn(client.account.getProfile, 'query').mockResolvedValueOnce({
      uin: '10009',
      avatarUrl: 'https://qh.qlogo.cn/g?b=qq&ek=other&s=0',
    } as NonNullable<Awaited<ReturnType<typeof client.account.getProfile.query>>>);
    const avatarUrl = avatarFromUin('10001')!;
    await mountCard(() => {}, undefined, { ...MEMBER, avatarUrl });
    expect(layer().querySelector('.weq-profile-avatar img')?.getAttribute('src')).toBe(
      cachedAvatarUrl(avatarUrl),
    );
  });

  it('QQ 号入口未传头像且资料未缓存时仍可生成头像', async () => {
    await mountCard(() => {}, undefined, { ...MEMBER, id: '' });
    expect(layer().querySelector('.weq-profile-avatar img')?.getAttribute('src')).toBe(
      cachedAvatarUrl(avatarFromUin(MEMBER.identityValue)),
    );
  });

  it('名片点击昵称复制并留在原处，展开按钮仍可进入详情', async () => {
    await mountCard(() => {}, undefined, { ...MEMBER, nick: '合成昵称' });
    const title = layer().querySelector<HTMLElement>('.weq-profile-name')!;
    await act(async () => title.click());
    expect(copyTextToClipboard).toHaveBeenCalledOnce();
    expect(copyTextToClipboard).toHaveBeenCalledWith('合成昵称', document);
    expect(expandContact).not.toHaveBeenCalled();
    act(() => layer().querySelector<HTMLButtonElement>('[aria-label="打开完整资料页"]')!.click());
    expect(expandContact).toHaveBeenCalledOnce();
  });
  it.each(['打开完整资料页', '聊天分析'])('从名片进入%s沿用补全后的头像', async (entry) => {
    vi.spyOn(client.account.getProfile, 'query').mockResolvedValueOnce({
      uid: 'u_peer',
      uin: '10009',
    } as NonNullable<Awaited<ReturnType<typeof client.account.getProfile.query>>>);
    await mountCard(
      () => {},
      undefined,
      profileTargetUser({ identity: 'u_peer', name: '成员' })!,
      '12345',
    );
    const button = [...layer().querySelectorAll('button')].find(
      (el) => (el.getAttribute('aria-label') || el.textContent) === entry,
    );
    expect(button).toBeDefined();
    act(() => button!.click());
    const avatarUrl = avatarFromUin('10009');
    if (entry === '打开完整资料页') {
      expect(expandContact).toHaveBeenLastCalledWith(
        expect.objectContaining({
          kind: 'person',
          contact: expect.objectContaining({ avatarUrl }),
        }),
      );
    } else {
      expect(vi.mocked(MemberAnalyticsDialog).mock.lastCall?.[0].member.avatarUrl).toBe(avatarUrl);
    }
  });

  it.each(['missing', 'failed'])(
    '仅有 UID 且资料 %s 时保留默认头像，不把 UID 当 QQ 号',
    async (result) => {
      const byUid = vi.spyOn(client.account.getProfile, 'query');
      if (result === 'failed') byUid.mockRejectedValueOnce(new Error('合成读取失败'));
      else byUid.mockResolvedValueOnce(null);
      await mountCard(
        () => {},
        undefined,
        profileTargetUser({ identity: 'u_unknown', name: '成员' })!,
      );
      expect(layer().querySelector('.weq-profile-avatar img')).toBeNull();
      expect(layer().querySelector('.weq-profile-avatar .has-default')).not.toBeNull();
    },
  );

  it('自己的本地身份不是 QQ UID 时按 QQ 号补资料，不把 self 前缀发给 UID 查询', async () => {
    await mountCard(() => {}, { x: 120, y: 120 }, { ...MEMBER, id: 'self:10001' });
    expect(client.account.getProfileByUin.query).toHaveBeenCalledWith({
      uin: '10001',
      expectedAccountUin: '10001',
      expectedAccountConfigId: 'source',
    });
  });
  beforeEach(() => {
    preferences.friendClue = false;
    preferences.extraDetails = false;
    preferences.uid = false;
    preferences.occupation = false;
    preferences.memberDetails = null;
    preferences.sportsData = undefined;
    preferences.visible = {};
    preferences.order = undefined;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
  });

  afterEach(() => {
    for (const root of roots) act(() => root.unmount());
    for (const host of hosts) host.remove();
    roots.length = 0;
    hosts.length = 0;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('自己的 QQ 号补全出 UID 后不再清空重查，退出加载并保留资料', async () => {
    const byUid = vi.spyOn(client.account.getProfile, 'query');
    const profile = {
      uid: 'u_self',
      uin: '10001',
      nick: '自己的昵称',
      signature: '自己的签名',
    } as NonNullable<Awaited<ReturnType<typeof client.account.getProfileByUin.query>>>;
    const byUin = vi.spyOn(client.account.getProfileByUin, 'query').mockResolvedValueOnce(profile);
    await mountCard(() => {}, { x: 120, y: 120 }, { ...MEMBER, id: 'self:10001' });
    expect(byUin).toHaveBeenCalledOnce();
    expect(byUid).not.toHaveBeenCalled();
    expect(layer().textContent).toContain('自己的签名');
    expect(layer().textContent).not.toContain('加载资料');
  });
  it('名片默认使用本地昵称，云端补全后更新名称并允许清空备注，不修改会话对象', async () => {
    let finish!: (value: { name: string; remark: string }) => void;
    vi.spyOn(client.account.getCardDisplayNames, 'query').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const member = {
      ...MEMBER,
      nick: '本地昵称',
      remark: '本地备注',
      displayName: '本地备注',
    } as User;
    await mountCard(() => {}, undefined, member);
    expect(layer().querySelector('.weq-profile-name')?.textContent).toBe(member.nick);
    expect(layer().textContent).toContain(member.remark);
    await act(async () => {
      finish({ name: '云端昵称', remark: '' });
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(layer().querySelector('.weq-profile-name')?.textContent).toBe('云端昵称');
    expect(layer().textContent).not.toContain('本地备注');
    expect(member.displayName).toBe('本地备注');
    expect(member.nick).toBe('本地昵称');
  });
  it('自己的资料读取失败后退出加载，不不断重试', async () => {
    const byUin = vi
      .spyOn(client.account.getProfileByUin, 'query')
      .mockRejectedValueOnce(new Error('合成读取失败'));
    await mountCard(() => {}, { x: 120, y: 120 }, { ...MEMBER, id: 'self:10001' });
    expect(byUin).toHaveBeenCalledOnce();
    expect(layer().textContent).not.toContain('加载资料');
  });
  it('点击对象已有真实 UID 时只查一次 UID，不退回自己的本地 ID', async () => {
    const byUid = vi.spyOn(client.account.getProfile, 'query').mockResolvedValueOnce(null);
    const byUin = vi.spyOn(client.account.getProfileByUin, 'query');
    const member = { ...MEMBER, id: 'self:10001', uid: 'u_self' };
    await mountCard(() => {}, { x: 120, y: 120 }, member);
    expect(byUid).toHaveBeenCalledOnce();
    expect(byUid).toHaveBeenCalledWith({
      uid: 'u_self',
      expectedAccountUin: '10001',
      expectedAccountConfigId: 'source',
    });
    expect(byUin).not.toHaveBeenCalled();
    expect(layer().textContent).not.toContain('加载资料');
  });

  it('portal 到 body，且层级高于所有写死的静态 z-index', async () => {
    await mountCard(() => {});
    const el = layer();
    expect(el.classList.contains('weq-member-pop-scrim')).toBe(true);
    expect(Number(el.style.zIndex)).toBeGreaterThan(STATIC_CSS_CEILING);
  });

  it('点遮罩空白处关闭，点卡片本体不关闭', async () => {
    let closed = 0;
    await mountCard(() => {
      closed += 1;
    });

    const card = layer().querySelector('.weq-member-pop');
    expect(card).toBeTruthy();
    act(() => {
      card!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
    });
    expect(closed).toBe(0);

    act(() => {
      layer().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
      layer().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(closed).toBe(1);
  });
  it('异步编辑区变高时上移并限制卡片高度，卸载时释放尺寸观察', async () => {
    let height = 80;
    const observers = new Map<Element, { resize: () => void; disconnect: () => void }>();
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(288);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(() => height);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly resize: () => void) {}
        observe(element: Element) {
          observers.set(element, { resize: this.resize, disconnect: this.disconnect });
        }
        disconnect = vi.fn();
      },
    );
    await mountCard(() => {});
    const card = layer().querySelector<HTMLElement>('.weq-member-pop')!;
    const observer = observers.get(card)!;
    expect(observer).toBeDefined();
    const top = Number.parseFloat(card.style.top);
    height = window.innerHeight;
    act(() => observer.resize());
    const expandedTop = Number.parseFloat(card.style.top);
    const maxHeight = Number.parseFloat(card.style.maxHeight);
    expect(expandedTop).toBeLessThan(top);
    expect(expandedTop).toBeGreaterThanOrEqual(10);
    expect(maxHeight).toBeLessThan(height);
    expect(expandedTop + maxHeight).toBeLessThanOrEqual(window.innerHeight - 10);
    act(() => roots.pop()!.unmount());
    expect(observer.disconnect).toHaveBeenCalledOnce();
  });
  it('窗口缩小后旧锚点超出视口时，也会横向夹回窗口内', async () => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(288);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(180);
    await mountCard(() => {}, { x: window.innerWidth + 500, y: 120 });
    const card = layer().querySelector<HTMLElement>('.weq-member-pop')!;
    expect(Number.parseFloat(card.style.left) + 288).toBeLessThanOrEqual(window.innerWidth);
    expect(Number.parseFloat(card.style.left)).toBeGreaterThanOrEqual(0);
  });
  it('名片避开状态栏与横屏安全区，键盘改变可视视口后同步收窄并重新定位', async () => {
    const style = document.documentElement.style;
    const previous = style.cssText;
    const viewport = Object.assign(new EventTarget(), {
      width: 402,
      height: 874,
      offsetTop: 0,
      offsetLeft: 0,
      scale: 1,
    });
    vi.stubGlobal('visualViewport', viewport);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(390);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(720);
    try {
      for (const [side, value] of Object.entries({ top: 59, bottom: 34, left: 24, right: 16 }))
        style.setProperty(`--weq-safe-${side}`, `${value}px`);
      await mountCard(() => {}, { x: 0, y: 0 });
      const card = layer().querySelector<HTMLElement>('.weq-member-pop')!;
      expect(Number.parseFloat(card.style.top)).toBe(69);
      expect(Number.parseFloat(card.style.left)).toBe(34);
      expect(Number.parseFloat(card.style.maxWidth)).toBe(338);
      viewport.height = 280;
      viewport.offsetTop = 96;
      act(() => viewport.dispatchEvent(new Event('resize')));
      expect(Number.parseFloat(card.style.top)).toBe(165);
      expect(Number.parseFloat(card.style.maxHeight)).toBe(197);
    } finally {
      style.cssText = previous;
    }
  });
  it('今日步数无数据或目标不匹配时整行隐藏，有数据时不显示常驻刷新按钮', async () => {
    preferences.visible = { sports: true };
    preferences.sportsData = undefined;
    await mountCard(() => {});
    expect(layer().querySelector('[data-profile-field="sports"] .weq-profile-data-row')).toBeNull();
    expect(layer().textContent).not.toContain('今日步数');
    expect(layer().textContent).not.toContain('QQ 未连接');
    act(() => roots.pop()!.unmount());
    hosts.pop()!.remove();

    preferences.sportsData = { targetUin: '99999', steps: 5200, wording: '' };
    await mountCard(() => {});
    expect(layer().querySelector('[data-profile-field="sports"] .weq-profile-data-row')).toBeNull();
    act(() => roots.pop()!.unmount());
    hosts.pop()!.remove();

    preferences.sportsData = { targetUin: MEMBER.identityValue, steps: 6789, wording: '' };
    await mountCard(() => {});
    const row = layer().querySelector('[data-profile-field="sports"] .weq-profile-data-row');
    expect(row?.textContent).toContain('今日步数');
    expect(row?.textContent).toContain('6,789 步');
    expect(row?.querySelector('button[aria-label="刷新今日步数"]')).toBeNull();
  });
});
