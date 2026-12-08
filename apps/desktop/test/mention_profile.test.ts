import { act, createElement as h, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import {
  ConvContext,
  ForwardKindContext,
  ReplyJumpContext,
} from '../src/renderer/src/state/messageContext';
import { QqMessageContent } from '../src/renderer/src/components/QqMessageContent';
import { ProfileNavigationContext } from '../src/renderer/src/lib/profileNavigation';
import { messageNodeClipboard } from '../src/renderer/src/lib/messageClipboard';
import type { MessageFontSizeEffect } from '@weq/codec';

vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => {
        if (key === 'useQuery') return () => ({ data: undefined, isLoading: false });
        if (key === 'useMutation') return () => ({ mutate() {}, isLoading: false });
        return proxy();
      },
    });
  return { trpc: proxy(), client: proxy() };
});

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  window.getSelection()?.removeAllRanges();
  vi.unstubAllGlobals();
});

const at = (data: Record<string, unknown>) => ({
  type: 'at',
  data: { textContent: '@合成成员 ', ...data },
});

function mount(
  elements: Array<{ type: string; data: Record<string, unknown> }>,
  {
    navigation = true,
    group = true,
    conv = '12345',
    fontSize,
    msgId = 'fixture',
  }: {
    navigation?: boolean;
    group?: boolean;
    conv?: string;
    fontSize?: MessageFontSizeEffect;
    msgId?: string;
  } = {},
) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const open = vi.fn();
  const jump = vi.fn();
  const bubbleClick = vi.fn();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let content: ReactNode = h(QqMessageContent, {
    elements,
    sendTimeMs: 0,
    msgId,
    fontSize,
  });
  content = h(ReplyJumpContext.Provider, { value: jump }, content);
  content = h(ConvContext.Provider, { value: conv }, content);
  content = h(ForwardKindContext.Provider, { value: group ? 'group' : 'c2c' }, content);
  content = h(ProfileNavigationContext.Provider, { value: navigation ? open : null }, content);
  act(() => root.render(h('div', { onClick: bubbleClick }, content)));
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return {
    host,
    open,
    jump,
    bubbleClick,
    mentions: () => [...host.querySelectorAll<HTMLElement>('.qq-at-element')],
  };
}

it('文本与行内节点放在同一正文盒中，气泡居中不拆散内容或换行', () => {
  const f = mount([
    { type: 'text', data: { textContent: '第一行\n' } },
    at({ atTargetUid: 'u_unloaded' }),
    { type: 'text', data: { textContent: '结尾' } },
  ]);
  const content = f.host.querySelector('.message-content')!;
  expect(content.children).toHaveLength(1);
  expect(content.firstElementChild?.className).toBe('qq-message-body');
  expect(content.firstElementChild?.textContent).toBe('第一行\n@合成成员 结尾');
  expect(content.firstElementChild?.querySelector('.qq-at-element')).not.toBeNull();
});

it('超大字覆盖数字、标点、链接和提及，保留交互及复制正文', () => {
  const elements = [
    { type: 'text', data: { textContent: '字1！\nhttps://example.org ' } },
    at({ atTargetUid: 'u_unloaded' }),
  ];
  const f = mount(elements, { fontSize: 'huge' });
  const body = f.host.querySelector('.qq-text-run')!;
  const large = [...body.querySelectorAll('.weq-message-font-large')];
  expect(large.map((node) => node.textContent).join('')).toBe(
    '字1！\nhttps://example.org @合成成员 ',
  );
  expect(body.querySelector('button.qq-link .weq-message-font-large')?.textContent).toBe(
    'https://example.org',
  );
  expect(f.mentions()[0]?.querySelector('.weq-message-font-large')?.textContent).toBe('@合成成员 ');
  expect(messageNodeClipboard(body).text).toBe(
    messageNodeClipboard(mount(elements).host.querySelector('.qq-text-run')!).text,
  );
});

it('大小字以整条正文计数，按消息稳定选择汉字字号', () => {
  const text = (textContent: string) => ({ type: 'text', data: { textContent } });
  const fontSize = { fontSize: 'mixed' as const };
  const styled = '.weq-message-font-small, .weq-message-font-large';
  expect(mount([text('𠮷')], fontSize).host.querySelector(styled)).toBeNull();
  const elements = [text('甲乙丙丁戊己庚辛'), text('123!ABC'), text('天地玄黄宇宙洪荒')];
  const body = mount(elements, fontSize).host.querySelector('.qq-text-run')!;
  const nodes = [...body.querySelectorAll(styled)];
  expect(nodes.length).toBeGreaterThan(0);
  expect(nodes.every((node) => /^\p{Script=Han}+$/u.test(node.textContent ?? ''))).toBe(true);
  expect(body.textContent).toBe('甲乙丙丁戊己庚辛123!ABC天地玄黄宇宙洪荒');
  expect(
    mount(elements, { ...fontSize, msgId: 'server' }).host.querySelector('.qq-text-run')?.innerHTML,
  ).toBe(body.innerHTML);
  const characterSizes = (root: Element) =>
    [...root.textContent!].map((_, index) => {
      const styledNode = [...root.querySelectorAll(styled)].find((node) => {
        const before = document.createRange();
        before.selectNodeContents(root);
        before.setEndBefore(node);
        const start = before.toString().length;
        return index >= start && index < start + node.textContent!.length;
      });
      return styledNode?.className;
    });
  const optimistic = mount([text(body.textContent!)], { ...fontSize, msgId: 'local' });
  expect(characterSizes(optimistic.host.querySelector('.qq-text-run')!)).toEqual(
    characterSizes(body),
  );
});

it('普通 @ 使用消息中的 UID 打开名片，传递群上下文并保留 UID 提示', () => {
  const f = mount([at({ atTargetUid: 'u_unloaded' })]);
  const mention = f.mentions()[0]!;
  act(() =>
    mention.dispatchEvent(
      new MouseEvent('click', { bubbles: true, detail: 1, clientX: 80, clientY: 90 }),
    ),
  );
  expect(f.open).toHaveBeenCalledWith(
    expect.objectContaining({
      id: 'u_unloaded',
      identityValue: 'u_unloaded',
      displayName: '合成成员',
    }),
    { x: 80, y: 90, trigger: mention },
    { code: '12345', name: '' },
  );
  expect(mention.title).toContain('u_unloaded');
  expect(f.bubbleClick).not.toHaveBeenCalled();
});

it.each([
  { atTargetUin: 10009 },
  { textEncodingFlag: 10009 },
  { atTargetUid: 'invalid', atTargetUin: '10009' },
])('明确 QQ 号可以打开名片，不能伪装成 UID：%j', (identity) => {
  const f = mount([at(identity)], { group: false, conv: '10008' });
  act(() => f.mentions()[0]!.click());
  expect(f.open).toHaveBeenCalledWith(
    expect.objectContaining({ id: '', identityLabel: 'QQ', identityValue: '10009' }),
    expect.anything(),
    undefined,
  );
});

it('同名的 @ 严格使用各自身份，不按显示文字或消息发送者猜测', () => {
  const f = mount([at({ atTargetUid: 'u_alice' }), at({ atTargetUid: 'u_bob' })]);
  act(() => {
    f.mentions()[0]!.click();
    f.mentions()[1]!.click();
  });
  expect(f.open.mock.calls.map(([user]) => user.id)).toEqual(['u_alice', 'u_bob']);
});

it('引用预览中的 @ 打开名片，不触发引用跳转，引用其它位置仍能跳转', () => {
  const f = mount([
    {
      type: 'reply',
      data: {
        origMsgSeq: '99',
        origElements: [at({ atTargetUid: 'u_quoted', atTargetUin: 10009 })],
      },
    },
  ]);
  const mention = f.mentions()[0]!;
  act(() => mention.click());
  expect(f.open.mock.calls[0]?.[0]).toMatchObject({ id: 'u_quoted', identityValue: '10009' });
  expect(f.jump).not.toHaveBeenCalled();
  expect(mention.dataset.weqAtUin).toBe('10009');
  act(() => f.host.querySelector<HTMLElement>('.qq-reply-quote-sender')!.click());
  expect(f.jump).toHaveBeenCalledOnce();
});

it.each(['Enter', ' '])('键盘 %j 可打开引用里的名片，不触发跳转或页面滚动', (key) => {
  const f = mount([
    { type: 'reply', data: { origMsgSeq: '99', origElements: [at({ atTargetUid: 'u_peer' })] } },
  ]);
  const mention = f.mentions()[0]!;
  expect(mention.tabIndex).toBe(0);
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  act(() => mention.dispatchEvent(event));
  expect(f.open).toHaveBeenCalledOnce();
  expect(f.jump).not.toHaveBeenCalled();
  expect(event.defaultPrevented).toBe(true);
});

it.each([
  { atTargetUid: 'all', atTargetUin: 10009 },
  { atTargetUid: 'u_peer', all: true },
  { atTargetUid: 'invalid' },
  { atTargetUin: 0 },
  {},
])('全体成员或缺少有效身份的 @ 不提供无效名片入口：%j', (identity) => {
  const f = mount([at(identity)]);
  const mention = f.mentions()[0]!;
  expect(mention.getAttribute('role')).not.toBe('button');
  expect(mention.classList.contains('cursor-pointer')).toBe(false);
  act(() => mention.click());
  expect(f.open).not.toHaveBeenCalled();
});

it('没有名片宿主时仅保留 @ 文字和身份，不显示可点击外观', () => {
  const f = mount([at({ atTargetUid: 'u_peer' })], { navigation: false });
  expect(f.mentions()[0]!.getAttribute('role')).not.toBe('button');
  expect(f.mentions()[0]!.classList.contains('cursor-pointer')).toBe(false);
  expect(f.host.textContent).toBe('@合成成员 ');
});

it('可点击的 @ 保留原始文字、换行与复制身份，不混入名片操作文案', () => {
  const f = mount([
    { type: 'text', data: { textContent: '前\n' } },
    at({ atTargetUid: 'u_peer', atTargetUin: 10009 }),
    { type: 'text', data: { textContent: '后' } },
  ]);
  const copied = messageNodeClipboard(f.host);
  expect(copied.text).toBe('前\n@合成成员 后');
  expect(copied.html).toContain('data-weq-at-uid="u_peer"');
  expect(copied.html).toContain('data-weq-at-uin="10009"');
  expect(copied.html).not.toContain('查看');
});
