import { act, createElement as h, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TipGroupElementType } from '@weq/codec';
import { GrayTipPokeMessage } from '../src/renderer/src/components/GrayTipPokeMessage';
import { GrayTipGroupMessage } from '../src/renderer/src/components/GrayTipGroupMessage';
import { GrayTipXmlMessage } from '../src/renderer/src/components/GrayTipXmlMessage';
import { GrayTipRevokeMessage } from '../src/renderer/src/components/GrayTipRevokeMessage';
import { FileTransferTipScopeContext } from '../src/renderer/src/state/messageContext';
import { ReplyJumpContext } from '../src/renderer/src/state/messageContext';
import { GrayTipLine } from '../src/renderer/src/im-template/template/messageRow';
import { GrayTipNamesContext, grayTipProfileTarget } from '../src/renderer/src/lib/grayTipProfile';
import { ProfileNavigationContext } from '../src/renderer/src/lib/profileNavigation';
import { createTemplateDemoData } from './support/templateDemoData';
import type { GroupMember } from '../src/renderer/src/im-template/template/types';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('../src/renderer/src/components/FaceEmoji', () => ({
  FaceEmoji: () => h('span', { role: 'img', 'aria-label': '表情' }, '表情'),
}));
const fileTransferTipQuery = vi.hoisted(() => vi.fn());
vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => {
        if (key === 'fileTransferTipOriginal') return { useQuery: fileTransferTipQuery };
        if (key === 'useQuery') return () => ({ data: undefined, isLoading: false });
        if (key === 'useMutation') return () => ({ mutate() {}, isLoading: false });
        return proxy();
      },
    });
  return { trpc: proxy(), client: proxy() };
});

const demo = createTemplateDemoData();
const alice: GroupMember = {
  ...demo.user,
  id: 'u_alice',
  identityValue: '10002',
  displayName: '同名',
  role: 'member',
  joinedAt: '',
};
const bob: GroupMember = { ...alice, id: 'u_bob', identityValue: '10003' };
const baseGroup = demo.conversations.find((item) => item.type === 'group')!;
const group = {
  ...baseGroup,
  id: '12345',
  group: { ...baseGroup.group, identityValue: '12345', name: '合成群' },
  members: [alice, bob],
};
const message = { ...demo.messages[0]!, sender: alice };
const self = { ...demo.user, id: 'self:10001', uid: 'u_self', identityValue: '10001' };
const cleanups: Array<() => void> = [];
beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function mount(content: ReactNode, navigation = true) {
  const open = vi.fn();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(h(ProfileNavigationContext.Provider, { value: navigation ? open : null }, content)),
  );
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return { host, open, people: () => [...host.querySelectorAll<HTMLButtonElement>('button')] };
}

it.each([
  [60, '1 分钟'],
  [3600, '1 小时'],
  [86400, '1 天'],
])('生成的群禁言灰条统一数字与时长间距：%s 秒', (duration, expected) => {
  const f = mount(
    h(GrayTipGroupMessage, {
      element: {
        type: 'grayTipGroup',
        data: {
          groupTipType: TipGroupElementType.KSHUTUP,
          user1GroupNick: '管理员123',
          user2GroupNick: '成员456',
          muteInfo: { duration, mutedUser: { groupNick: '成员456' } },
        },
      },
    }),
  );
  expect(f.host.textContent).toContain(`禁言了 ${expected}`);
  expect(f.host.textContent).toContain('成员456');
});

it('戳一戳灰条中同名的两个人分别打开自己的名片', () => {
  const f = mount(
    h(GrayTipPokeMessage, {
      conversation: group,
      message,
      user: self,
      element: {
        type: 'grayTipPoke',
        data: {
          grayTipXmlContent: '<gtip><qq uin="u_alice"/><nor txt="拍了拍"/><qq uin="u_bob"/></gtip>',
        },
      },
    }),
  );
  expect(f.people()).toHaveLength(2);
  act(() => f.people()[0]!.click());
  expect(f.open).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: 'u_alice', identityValue: '10002' }),
    expect.anything(),
    { code: '12345', name: '合成群' },
  );
  act(() => f.people()[1]!.click());
  expect(f.open).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: 'u_bob', identityValue: '10003' }),
    expect.anything(),
    { code: '12345', name: '合成群' },
  );
});

it.each(['xml', 'json'])('%s 中的 QQ 互动小图使用 HTTPS 加载', (format) => {
  const src = 'http://tianquan.gtimg.cn/nudgeaction/item/9/expression.jpg';
  const f = mount(
    h(GrayTipPokeMessage, {
      element: {
        type: 'grayTipPoke',
        data:
          format === 'xml'
            ? { grayTipXmlContent: `<gtip><img src="${src}"/></gtip>` }
            : { tipJson: JSON.stringify({ items: [{ type: 'img', src }] }) },
      },
    }),
  );
  expect(f.host.querySelector('img')?.src).toBe(
    'https://tianquan.gtimg.cn/nudgeaction/item/9/expression.jpg',
  );
});

it.each(['grayTipPoke', 'grayTipXml'] as const)('%s 按所有身份别名查找本地名称', (type) => {
  const f = mount(
    h(type === 'grayTipPoke' ? GrayTipPokeMessage : GrayTipXmlMessage, {
      conversation: group,
      message,
      element: {
        type,
        data: {
          grayTipXmlContent: '<gtip><qq uin="99999" uid="u_bob" nm="u_bob"/></gtip>',
        },
      },
    }),
  );
  expect(f.host.textContent).toBe('同名');
});

it.each(['xml', 'json'])('%s 中的 UID 占位不覆盖人物快照或附加昵称', (format) => {
  const f = mount(
    h(GrayTipPokeMessage, {
      conversation: { ...group, members: [] },
      element: {
        type: 'grayTipPoke',
        data: {
          ...(format === 'xml'
            ? { grayTipXmlContent: '<gtip><qq uin="u_unloaded" nm="u_unloaded"/></gtip>' }
            : {
                tipJson: JSON.stringify({
                  items: [{ type: 'qq', uid: 'u_unloaded', txt: 'u_unloaded' }],
                }),
              }),
          actionInitiator: { uid: 'u_unloaded', nickname: 'u_unloaded' },
          actionAttributes: [{ key: 'nick_str1', value: '消息中的昵称' }],
        },
      },
    }),
  );
  expect(f.host.textContent).toBe('消息中的昵称');
});

it('JSON 参数中的自己显示为你，其他参与者可通过 UID 别名匹配', () => {
  const f = mount(
    h(GrayTipPokeMessage, {
      conversation: { ...group, members: [{ ...bob, id: 'member:10003', uid: 'u_bob' }] },
      user: self,
      element: {
        type: 'grayTipPoke',
        data: {
          tipJson: JSON.stringify({
            items: [
              { type: 'url', param: ['u_self'], txt: 'u_self' },
              { type: 'nor', txt: '戳了戳' },
              { type: 'qq', uid: 'u_bob', txt: 'u_bob' },
            ],
          }),
        },
      },
    }),
  );
  expect(f.host.textContent).toBe('你戳了戳同名');
});

it('群提示使用明确的 user1Uid，不按昵称或消息发送人猜测身份', () => {
  const f = mount(
    h(GrayTipGroupMessage, {
      conversation: group,
      message,
      element: {
        type: 'grayTipGroup',
        data: {
          groupTipType: TipGroupElementType.KMEMBERADD,
          user1Nick: '同名',
          user1Uid: 'u_bob',
        },
      },
    }),
  );
  expect(f.people()).toHaveLength(1);
  act(() => f.people()[0]!.click());
  expect(f.open.mock.calls[0]![0]).toMatchObject({ id: 'u_bob', identityValue: '10003' });
});

it('灰条名片首帧保留精确匹配成员的群内资料，不借用同名发送人的资料', () => {
  const member = {
    ...bob,
    joinedAt: '2024-09-01T00:00:00+08:00',
    lastSpeakAt: '2024-09-02T03:04:05+08:00',
    memberLevel: 8,
    customTitle: '合成头衔',
    muteUntil: '2030-01-01T00:00:00+08:00',
  };
  const f = mount(
    h(GrayTipXmlMessage, {
      conversation: { ...group, members: [alice, member] },
      message,
      element: {
        type: 'grayTipXml',
        data: { grayTipXmlContent: '<gtip><qq uin="10003" nm="同名"/></gtip>' },
      },
    }),
  );
  act(() => f.people()[0]!.click());
  expect(f.open.mock.calls[0]![0]).toMatchObject({
    id: bob.id,
    profileContext: { groupCode: group.id, groupName: group.group.name, member },
  });
  const unknown = grayTipProfileTarget(['u_unknown'], '同名', group, message);
  expect(unknown?.member).toBeUndefined();
});

it('XML 灰条支持 UID、明确 QQ 号和未加载的用户，不把数字当作 UID', () => {
  const f = mount(
    h(GrayTipXmlMessage, {
      conversation: group,
      message,
      element: {
        type: 'grayTipXml',
        data: {
          grayTipXmlContent:
            '<gtip><qq uin="u_unloaded" nm="未加载成员"/><nor txt="邀请了"/><qq uin="10009" nm="群外成员"/></gtip>',
        },
      },
    }),
  );
  expect(f.people()).toHaveLength(2);
  act(() => f.people()[0]!.click());
  expect(f.open.mock.calls[0]![0]).toMatchObject({ id: 'u_unloaded', identityValue: 'u_unloaded' });
  act(() => f.people()[1]!.click());
  expect(f.open.mock.calls[1]![0]).toMatchObject({ id: '', identityValue: '10009' });
});

it.each(['63954', '9007199254740993'])('贴表情灰条按 msgseq=%s 跳转到原消息', (seq) => {
  const jump = vi.fn();
  const f = mount(
    h(
      ReplyJumpContext.Provider,
      { value: jump },
      h(GrayTipXmlMessage, {
        conversation: group,
        message,
        element: {
          type: 'grayTipXml',
          data: {
            grayTipXmlContent: `<gtip align="center"><nor txt="回应了你的"/><url jp="" msgseq="${seq}" col="3" txt="消息:"/><face type="1" id="424"/></gtip>`,
          },
        },
      }),
    ),
  );
  const link = f.host.querySelector<HTMLButtonElement>('button[title="跳转到原消息"]');
  expect(link?.textContent).toBe('消息:');
  expect(f.host.textContent).toBe('回应了你的消息:表情');
  const bubble = vi.fn();
  document.body.addEventListener('click', bubble);
  cleanups.push(() => document.body.removeEventListener('click', bubble));
  act(() => link!.click());
  expect(jump).toHaveBeenCalledTimes(1);
  expect(jump).toHaveBeenCalledWith({ seq });
  expect(bubble).not.toHaveBeenCalled();
});

it.each(['self', 'peer'])('文件收发双方可打开各自的名片，文件名仍定位原消息（%s）', (direction) => {
  const source = demo.conversations.find((item) => item.type === 'direct')!;
  const peer = { ...source.otherUser, id: 'u_peer', identityValue: '10004', displayName: '小林' };
  const conversation = { ...source, otherUser: peer };
  const scope = {
    kind: 'c2c' as const,
    conv: conversation.id,
    expectedAccountUin: '10001',
    expectedAccountConfigId: 'account-a',
  };
  const jump = vi.fn();
  const msgId = '9132756432187654321';
  fileTransferTipQuery.mockReturnValue({ data: { msgId, msgSeq: '22', direction } });
  const f = mount(
    h(
      FileTransferTipScopeContext.Provider,
      { value: scope },
      h(
        ReplyJumpContext.Provider,
        { value: jump },
        h(GrayTipLine, {
          gt: {
            kind: 'grayTipFileRecv',
            el: {
              type: 'grayTipFileRecv',
              data: { fileName: '文件.zip', fileSize: 1024, fileToken: 'transfer-a' },
            },
          },
          conversation,
          message: { ...message, conversationId: conversation.id, msgId: '52', msgSeq: '24' },
          user: self,
        }),
      ),
    ),
  );
  expect(fileTransferTipQuery).toHaveBeenCalledWith(
    { ...scope, tipId: '52', tipSeq: 24 },
    expect.anything(),
  );
  expect(f.host.textContent).toContain(
    direction === 'self' ? '小林接收了你发送的文件' : '你接收了小林发送的文件',
  );
  const profileButtons = f.host.querySelectorAll<HTMLButtonElement>(
    '[data-weq-force-click="profile"]',
  );
  expect(profileButtons).toHaveLength(2);
  for (const button of profileButtons) act(() => button.click());
  expect(f.open.mock.calls.map(([person]) => person.id)).toEqual(
    direction === 'self' ? [peer.id, self.uid] : [self.uid, peer.id],
  );
  expect(jump).not.toHaveBeenCalled();
  const link = f.host.querySelector<HTMLButtonElement>('button[title="跳转到原文件消息"]');
  expect(link?.textContent).toBe('文件.zip');
  act(() => link!.click());
  expect(jump).toHaveBeenCalledWith({ msgId, seq: '22' });
});

it('临时会话通过私聊对端打开名片，来源群号保持原用途', () => {
  const source = demo.conversations.find((item) => item.type === 'direct')!;
  const peer = { ...source.otherUser, id: 'u_peer', identityValue: '10004', displayName: '小林' };
  const f = mount(
    h(GrayTipLine, {
      gt: {
        kind: 'grayTipTempSession',
        el: { type: 'grayTipTempSession', data: { tempSessionGroupCode: '12345' } },
      },
      conversation: { ...source, otherUser: peer },
    }),
  );
  expect(f.people()).toHaveLength(1);
  act(() => f.people()[0]!.click());
  expect(f.open.mock.calls[0]![0]).toMatchObject({ id: peer.id, identityValue: '10004' });
});

it.each(['', '0', '-1', '1.5', '12oops', '1e3'])(
  'XML 灰条缺失或无效的 msgseq=%s 保留文字，不猜测跳转目标',
  (seq) => {
    const f = mount(
      h(GrayTipXmlMessage, {
        conversation: group,
        message,
        element: {
          type: 'grayTipXml',
          data: {
            grayTipXmlContent: `<gtip><url jp="https://example.invalid/?msgseq=123" msgseq="${seq}">消息</url></gtip>`,
          },
        },
      }),
    );
    expect(f.people()).toHaveLength(0);
    expect(f.host.textContent).toBe('消息');
  },
);

it('JSON 人名按各自 UID 定位，普通链接、仅有昵称和数字动作参数不变成名片', () => {
  const f = mount(
    h(GrayTipPokeMessage, {
      conversation: group,
      message,
      element: {
        type: 'grayTipPoke',
        data: {
          tipJson: JSON.stringify({
            items: [
              { type: 'qq', uid: alice.id, nm: '同名' },
              { type: 'url', param: [bob.id], nm: '同名' },
              { type: 'url', param: ['https://example.invalid'], txt: '普通链接' },
              { type: 'url', param: ['10002'], txt: '数字动作参数' },
              { type: 'qq', nm: '仅有昵称' },
              { type: 'qq', uid: 12345, nm: '非字符串身份' },
            ],
          }),
        },
      },
    }),
  );
  expect(f.people()).toHaveLength(2);
  act(() => f.people()[1]!.click());
  expect(f.open.mock.calls[0]![0]).toMatchObject({ id: bob.id, identityValue: bob.identityValue });
  expect(f.host.textContent).toContain('普通链接数字动作参数仅有昵称非字符串身份');
});

it('群主授衔灰条通过人物跳转参数打开获授者的名片', () => {
  const f = mount(
    h(GrayTipLine, {
      gt: {
        kind: 'grayTipPoke',
        el: {
          type: 'grayTipPoke',
          data: {
            tipJson: JSON.stringify({
              align: 'center',
              items: [
                { txt: '恭喜', type: 'nor' },
                { col: '3', jp: '5', param: ['10009'], txt: '获授成员', type: 'url' },
                { txt: '获得群主授予的', type: 'nor' },
                {
                  col: '3',
                  jp: 'https://example.invalid/medal?uin=10009',
                  txt: '专属头衔',
                  type: 'url',
                },
                { txt: '头衔', type: 'nor' },
              ],
            }),
          },
        },
      },
      conversation: group,
      message,
      user: self,
    }),
  );
  expect(f.people()).toHaveLength(1);
  expect(f.people()[0]?.textContent).toBe('获授成员');
  act(() => f.people()[0]!.click());
  expect(f.open).toHaveBeenCalledWith(
    expect.objectContaining({ identityLabel: 'QQ', identityValue: '10009' }),
    expect.anything(),
    { code: '12345', name: '合成群' },
  );
});

it('缺少身份或出现明确 UID／QQ 号冲突时不按同名发送者兜底', () => {
  const f = mount(
    h(GrayTipPokeMessage, {
      conversation: group,
      message,
      user: self,
      element: {
        type: 'grayTipPoke',
        data: {
          grayTipXmlContent:
            '<gtip><qq nm="同名"/><qq nm="你"/><qq uin="10003" uid="u_alice" nm="冲突身份"/><qq uin="javascript:alert(1)" nm="无效身份"/></gtip>',
        },
      },
    }),
  );
  expect(f.people()).toHaveLength(0);
  expect(f.open).not.toHaveBeenCalled();
  expect(grayTipProfileTarget([], '同名', group, message, self)).toBeUndefined();
  expect(grayTipProfileTarget([null, 10002, {}], '同名', group, message, self)).toBeUndefined();
  expect(
    grayTipProfileTarget(
      ['bad-user'],
      '同名',
      { ...group, members: [{ ...alice, id: 'bad-user' }] },
      message,
      self,
    ),
  ).toBeUndefined();
  expect(grayTipProfileTarget(['self:10001'], '你', group, message, self)).toMatchObject({
    identity: 'u_self',
    uin: '10001',
  });
});

it.each(['qq', 'url'])('没有人物跳转标记的数字参数仅用于 qq 人名节点（%s）', (type) => {
  const f = mount(
    h(GrayTipPokeMessage, {
      conversation: group,
      message,
      element: {
        type: 'grayTipPoke',
        data: {
          tipJson: JSON.stringify({
            items: [{ type, param: [bob.identityValue], nm: '参数中的成员' }],
          }),
        },
      },
    }),
  );
  expect(f.people()).toHaveLength(type === 'qq' ? 1 : 0);
  if (type === 'qq') {
    act(() => f.people()[0]!.click());
    expect(f.open.mock.calls[0]![0]).toMatchObject({
      id: bob.id,
      identityValue: bob.identityValue,
    });
  }
});

it('同一人重复出现时各节点均可点击，不产生重复组件键', () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const f = mount(
    h(GrayTipPokeMessage, {
      conversation: group,
      message,
      element: {
        type: 'grayTipPoke',
        data: {
          grayTipXmlContent:
            '<gtip><qq uin="u_alice"/><nor txt="拍了拍"/><qq uin="u_alice"/></gtip>',
        },
      },
    }),
  );
  expect(f.people()).toHaveLength(2);
  act(() => {
    f.people()[0]!.click();
    f.people()[1]!.click();
  });
  expect(f.open).toHaveBeenCalledTimes(2);
  expect(f.open.mock.calls.every(([person]) => person.id === alice.id)).toBe(true);
  expect(errors).not.toHaveBeenCalled();
});

it('禁言灰条的目标和操作者各自定位，群名不是用户入口', () => {
  const f = mount(
    h(GrayTipGroupMessage, {
      conversation: group,
      message,
      element: {
        type: 'grayTipGroup',
        data: {
          groupTipType: TipGroupElementType.KSHUTUP,
          muteInfo: {
            operator: { uid: alice.id },
            mutedUser: { uid: bob.id, groupNick: '目标成员' },
            duration: 60,
          },
        },
      },
    }),
  );
  expect(f.people()).toHaveLength(2);
  act(() => f.people()[0]!.click());
  expect(f.open.mock.calls[0]![0].id).toBe(bob.id);
  act(() => f.people()[1]!.click());
  expect(f.open.mock.calls[1]![0].id).toBe(alice.id);
  const rename = mount(
    h(GrayTipGroupMessage, {
      conversation: group,
      message,
      element: {
        type: 'grayTipGroup',
        data: {
          groupTipType: TipGroupElementType.KGROUPNAMEMODIFIED,
          user1Uid: alice.id,
          user1Nick: '同名',
          groupTipGroupName: '10003',
        },
      },
    }),
  );
  expect(rename.people()).toHaveLength(1);
  expect(rename.host.textContent).toContain('10003');
});

it('入群审核和移出群聊分别打开参与者的名片', () => {
  const join = mount(
    h(GrayTipGroupMessage, {
      conversation: group,
      user: self,
      element: {
        type: 'grayTipGroup',
        data: {
          groupTipType: TipGroupElementType.KMEMBERADD,
          user1Uid: bob.id,
          user2Uid: alice.id,
        },
      },
    }),
  );
  expect(join.host.textContent).toBe('同名加入了群聊（同名审核通过）');
  expect(join.people()).toHaveLength(2);
  for (const button of join.people()) act(() => button.click());
  expect(join.open.mock.calls.map(([person]) => person.id)).toEqual([bob.id, alice.id]);

  const remove = mount(
    h(GrayTipGroupMessage, {
      conversation: group,
      user: self,
      element: {
        type: 'grayTipGroup',
        data: { groupTipType: TipGroupElementType.KQUITTE, user1Uid: alice.id },
      },
    }),
  );
  expect(remove.people()).toHaveLength(2);
  for (const button of remove.people()) act(() => button.click());
  expect(remove.open.mock.calls.map(([person]) => person.id)).toEqual([alice.id, self.uid]);
});

it('未加载昵称的个人禁言仍可打开目标名片，全员禁言只显示操作者', () => {
  const render = (mutedUser?: { uid: string }) =>
    mount(
      h(GrayTipGroupMessage, {
        conversation: group,
        element: {
          type: 'grayTipGroup',
          data: {
            groupTipType: TipGroupElementType.KSHUTUP,
            muteInfo: { duration: 60, operator: { uid: alice.id }, mutedUser },
          },
        },
      }),
    );
  const personal = render({ uid: 'u_unloaded' });
  expect(personal.people()).toHaveLength(2);
  act(() => personal.people()[0]!.click());
  expect(personal.open.mock.calls[0]![0].id).toBe('u_unloaded');
  const all = render();
  expect(all.people()).toHaveLength(1);
  act(() => all.people()[0]!.click());
  expect(all.open.mock.calls[0]![0].id).toBe(alice.id);
});

it('撤回灰条分别定位操作者和原作者，自己的别名复用真实身份', () => {
  const f = mount(
    h(GrayTipRevokeMessage, {
      conversation: group,
      message,
      user: self,
      element: {
        type: 'grayTipRevoke',
        data: { recallSenderUid: bob.id, recallSenderNick: '同名', recallRevokeUid: 'u_self' },
      },
    }),
  );
  expect(f.people()).toHaveLength(2);
  act(() => f.people()[0]!.click());
  expect(f.open.mock.calls[0]![0]).toMatchObject({
    id: 'u_self',
    identityValue: '10001',
    displayName: '你',
  });
  act(() => f.people()[1]!.click());
  expect(f.open.mock.calls[1]![0].id).toBe(bob.id);
});

it('共用灰条行传递自己的身份，无名片宿主时只显示文字', () => {
  const gt = {
    kind: 'grayTipXml',
    el: {
      type: 'grayTipXml',
      data: { grayTipXmlContent: '<gtip><qq uin="u_self" nm="自己"/></gtip>' },
    },
  };
  const f = mount(h(GrayTipLine, { gt, conversation: group, message, user: self }));
  expect(f.people()).toHaveLength(1);
  act(() => f.people()[0]!.click());
  expect(f.open.mock.calls[0]![0]).toMatchObject({ id: 'u_self', identityValue: '10001' });
  const fallback = mount(h(GrayTipLine, { gt, conversation: group, message, user: self }), false);
  expect(fallback.people()).toHaveLength(0);
  expect(fallback.host.textContent).toBe('自己');
});

it('私聊戳一戳的普通 XML 灰条按 UID 显示自己的昵称', () => {
  const conversation = demo.conversations.find((item) => item.type === 'direct')!;
  const user = { ...self, displayName: '自己的昵称' };
  const f = mount(
    h(GrayTipLine, {
      conversation,
      user,
      gt: {
        kind: 'grayTipXml',
        el: {
          type: 'grayTipXml',
          data: {
            grayTipXmlContent: `<gtip><qq uin="u_self" nm=""/><nor txt="戳了戳"/><qq uin="${conversation.otherUser.id}" nm=""/></gtip>`,
          },
        },
      },
    }),
  );
  expect(f.host.textContent).toBe(`自己的昵称戳了戳${conversation.otherUser.displayName}`);
  act(() => f.people()[0]!.click());
  expect(f.open.mock.calls[0]![0]).toMatchObject({ id: 'u_self', identityValue: '10001' });
});

it('群邀请的两个人可分别从群名片和本地个人资料显示名称', () => {
  const f = mount(
    h(
      GrayTipNamesContext.Provider,
      {
        value: new Map([
          [alice.id, '个人昵称'],
          [bob.id, '受邀者昵称'],
        ]),
      },
      h(GrayTipXmlMessage, {
        conversation: { ...group, members: [{ ...alice, displayName: '邀请者群名片' }] },
        element: {
          type: 'grayTipXml',
          data: {
            grayTipXmlContent:
              '<gtip><qq uin="u_alice" jp="10002"/><nor txt="邀请"/><qq uin="u_bob" jp="10003"/><nor txt="加入了群聊。"/></gtip>',
          },
        },
      }),
    ),
  );
  expect(f.host.textContent).toBe('邀请者群名片邀请受邀者昵称加入了群聊。');
  act(() => f.people()[1]!.click());
  expect(f.open.mock.calls[0]![0]).toMatchObject({ id: 'u_bob', identityValue: '10003' });
});

it('灰条中未加载进群成员列表的人优先使用本地资料缓存而非旧 XML 昵称', () => {
  const f = mount(
    h(
      GrayTipNamesContext.Provider,
      {
        value: new Map([[bob.id, '本地好友备注']]),
      },
      h(GrayTipXmlMessage, {
        conversation: { ...group, members: [{ ...alice, displayName: '邀请者群名片' }] },
        element: {
          type: 'grayTipXml',
          data: {
            grayTipXmlContent:
              '<gtip><qq uin="u_alice" nm="旧群员名"/><nor txt="邀请"/><qq uin="u_bob" nm="旧受邀名"/><nor txt="加入了群聊。"/></gtip>',
          },
        },
      }),
    ),
  );
  expect(f.host.textContent).toBe('邀请者群名片邀请本地好友备注加入了群聊。');
});

it('灰条名片的合成布局', () => {
  const f = mount(
    h(
      'div',
      null,
      h(GrayTipPokeMessage, {
        conversation: group,
        message,
        user: self,
        element: {
          type: 'grayTipPoke',
          data: {
            grayTipXmlContent:
              '<gtip><qq uin="u_self" nm="自己"/><nor txt="拍了拍"/><qq uin="u_alice" nm="成员"/></gtip>',
          },
        },
      }),
      h(GrayTipGroupMessage, {
        conversation: group,
        message,
        element: {
          type: 'grayTipGroup',
          data: {
            groupTipType: TipGroupElementType.KGROUPNAMEMODIFIED,
            user1Uid: alice.id,
            user1Nick: '很长很长的合成群成员昵称用于检查换行',
            groupTipGroupName: '合成的新群名',
          },
        },
      }),
      h(GrayTipXmlMessage, {
        conversation: group,
        element: {
          type: 'grayTipXml',
          data: {
            grayTipXmlContent:
              '<gtip><qq uin="10009" nm="群外成员"/><nor txt="邀请了"/><qq nm="身份未知的成员"/></gtip>',
          },
        },
      }),
    ),
  );
  const output = process.env.WEQ_GRAYTIP_LAYOUT;
  if (!output) return;
  mkdirSync(output, { recursive: true });
  const styles = ['index.css', 'profile-avatar.css', 'gray-tip-profile.css']
    .map((file) => `<link rel="stylesheet" href="/@fs${resolve('src/renderer/src/styles', file)}">`)
    .join('');
  writeFileSync(
    resolve(output, 'gray-tip-profile.html'),
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8">${styles}<style>html,body{margin:0;font-family:system-ui;background:var(--background);color:var(--foreground)}*,*::before,*::after{box-sizing:border-box}main{padding:24px;max-width:900px;margin:auto}.weq-graytip{padding:12px;border-bottom:1px solid var(--border)}</style><body><main>${f.host.innerHTML}</main></body></html>`,
  );
});
