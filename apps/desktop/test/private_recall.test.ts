import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatPane } from '../src/renderer/src/im-template/template/chatPane';
import { createTemplateDemoData } from './support/templateDemoData';
import type { Message } from '../src/renderer/src/im-template/template/types';
import { isMineMessage } from '../src/renderer/src/lib/messageDirection';
import { resolveLiveMessage } from '../src/renderer/src/lib/messageSelection';

const recall = vi.hoisted(() => vi.fn());
vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (path = ''): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => {
        if (key === 'useQuery') return () => ({ data: undefined });
        if (key === 'useMutation')
          return () => ({ mutate: path.endsWith('.recallMessage') ? recall : vi.fn() });
        return proxy(`${path}.${String(key)}`);
      },
    });
  return { trpc: proxy(), client: proxy() };
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  recall.mockReset();
});

function mount(overrides: Partial<Message> = {}, sendAvailable = true) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  const demo = createTemplateDemoData();
  const user = { ...demo.user, id: 'self:10001', identityValue: '10001', uid: 'u_self' };
  const conversation = demo.conversations.find((row) => row.type === 'direct')!;
  const message: Message = {
    id: 'recall-source',
    conversationId: conversation.id,
    senderId: user.id,
    body: '测试消息',
    createdAt: new Date().toISOString(),
    msgSeq: '42',
    clientSeq: '17',
    msgRandom: '123456',
    ...overrides,
  };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const renderPane = (currentMessage: Message) => {
    act(() => {
      root.render(
        createElement(ChatPane, {
          user,
          conversation,
          messages: [currentMessage],
          loading: false,
          sendAvailable,
          draft: '',
          onSend: vi.fn(),
          onDraftChange: vi.fn(),
          onDraftClear: vi.fn(),
          onBack: vi.fn(),
        }),
      );
    });
  };
  renderPane(message);
  const row = host.querySelector(`[data-message-id="${message.id}"] .message-bubble`)!;
  act(() =>
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 30, clientY: 30 })),
  );
  return {
    conversation,
    user,
    message,
    rerender: (next: Partial<Message>) => renderPane({ ...message, ...next }),
    button: () =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('.message-context-menu button')).find(
        (button) => button.textContent === '撤回',
      ),
    close: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

describe('私聊撤回入口', () => {
  it('缺少 QQ 号时按 UID 识别自己，不采信对方转发元素的 isSender', () => {
    const demo = createTemplateDemoData();
    const conversation = demo.conversations.find((row) => row.type === 'direct')!;
    const user = { ...demo.user, uid: 'u_self', identityValue: '10001' };
    const message = { senderUid: 'u_self', senderUin: '0', elements: [] };
    expect(isMineMessage(message, conversation, user)).toBe(true);
    expect(isMineMessage({ ...message, senderUin: '' }, conversation, user)).toBe(true);
    expect(isMineMessage({ ...message, senderUin: '20002' }, conversation, user)).toBe(false);
    expect(
      isMineMessage(
        { ...message, senderUid: 'u_peer', elements: [{ data: { isSender: true } }] },
        conversation,
        user,
      ),
    ).toBe(false);
  });
  it.each([
    { senderId: 'self:10001' },
    { senderId: '10001' },
    { senderId: 'u_self' },
    { source: 'roaming' as const, ntSeqVerified: true, localSent: true },
    { source: 'roaming' as const, ntSeqVerified: true },
  ])('自己的消息显示撤回并传递完整定位 %j', (message) => {
    const f = mount(message);
    try {
      expect(f.button()).toBeDefined();
      expect(f.button()!.disabled).toBe(false);
      act(() => f.button()!.click());
      expect(recall).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'c2c',
          conv: f.conversation.otherUser.id,
          sequence: 42,
          clientSequence: 17,
          random: 123456,
          timestamp: expect.any(Number),
        }),
        expect.any(Object),
      );
    } finally {
      f.close();
    }
  });

  it.each([
    [{ source: 'roaming' as const }, true, '漫游'],
    [{ clientSeq: undefined }, true, '定位'],
    [{ msgRandom: undefined }, true, '定位'],
    [{ msgSeq: undefined }, true, '序号'],
    [{ createdAt: 'invalid' }, true, '定位'],
    [{ optimistic: 'sending' as const }, true, '发送中'],
    [{}, false, '在线能力受限'],
    [{ createdAt: new Date(Date.now() - 180_000).toISOString() }, true, '2 分钟'],
  ])('不可执行时保留菜单并说明原因 %j', (message, online, reason) => {
    const f = mount(message, online);
    try {
      expect(f.button()).toBeDefined();
      // 菜单里的禁用项保持可聚焦（便于读出不可用原因），所以不再带原生 disabled，
      // 只标 aria-disabled。
      expect(f.button()!.getAttribute('aria-disabled')).toBe('true');
      expect(f.button()!.title).toContain(reason);
      act(() => f.button()!.click());
      expect(recall).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });

  it('对方消息没有撤回权限时整项不出现', () => {
    const f = mount({ senderId: 'u_peer' });
    try {
      // 私聊里不是自己的消息、也没有群管理越级权限 → 「撤回」整项不渲染。
      expect(f.button()).toBeUndefined();
      expect(recall).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });

  it('菜单打开期间消息由本地发送缓存切换为入库记录后，首次点击撤回立即生效', () => {
    const f = mount({
      id: 'roaming:protocol:42:999',
      outgoingId: 'optimistic-1',
      source: 'roaming',
      sourceFormat: 'protocol',
      localSent: true,
      ntSeqVerified: true,
    });
    try {
      f.rerender({
        id: '7482910456',
        outgoingId: 'optimistic-1',
        source: undefined,
        sourceFormat: undefined,
        localSent: undefined,
        ntSeqVerified: undefined,
      });
      expect(f.button()?.getAttribute('aria-disabled')).toBeNull();
      act(() => f.button()!.click());
      expect(recall).toHaveBeenCalledTimes(1);
      expect(recall).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'c2c',
          conv: f.conversation.otherUser.id,
          sequence: 42,
          clientSequence: 17,
          random: 123456,
        }),
        expect.any(Object),
      );
    } finally {
      f.close();
    }
  });

  it('菜单在乐观占位期打开后，入库同步到位会自动解锁撤回并首次点击生效', () => {
    const f = mount({
      id: 'optimistic-2',
      optimistic: 'sent',
      clientSeq: undefined,
    });
    try {
      expect(f.button()?.getAttribute('aria-disabled')).toBe('true');
      f.rerender({
        id: '7482910457',
        outgoingId: 'optimistic-2',
        optimistic: undefined,
        clientSeq: '19',
      });
      expect(f.button()?.getAttribute('aria-disabled')).toBeNull();
      act(() => f.button()!.click());
      expect(recall).toHaveBeenCalledTimes(1);
      expect(recall).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'c2c',
          sequence: 42,
          clientSequence: 19,
          random: 123456,
        }),
        expect.any(Object),
      );
    } finally {
      f.close();
    }
  });

  it('resolveLiveMessage 按稳定标识与协议定位匹配新行，且不误匹配撤回灰条', () => {
    const base: Message = {
      id: 'roaming:protocol:42:999',
      conversationId: 'g-1',
      senderId: 'self:10001',
      senderUid: 'u_self',
      body: '你好',
      createdAt: new Date().toISOString(),
      msgSeq: '42',
      msgRandom: '123456',
      source: 'roaming',
      sourceFormat: 'protocol',
      ntSeqVerified: true,
    };
    const dbRow: Message = {
      ...base,
      id: '7482910999',
      source: undefined,
      sourceFormat: undefined,
    };
    const grayTip: Message = {
      ...dbRow,
      id: 'gray-42',
      qqElements: [{ type: 'grayTipRevoke', data: { recallDisplayText: '你撤回了一条消息' } }],
    };
    expect(resolveLiveMessage([grayTip], base, false)).toBeUndefined();
    expect(resolveLiveMessage([grayTip, dbRow], base, false)?.id).toBe('7482910999');
    expect(resolveLiveMessage([{ ...dbRow, timelineKey: base.id }], base, true)?.id).toBe(
      '7482910999',
    );
  });
});
