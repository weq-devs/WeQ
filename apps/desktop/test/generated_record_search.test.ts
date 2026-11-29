import { act, createElement as h, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ChatRecordsModal } from '../src/renderer/src/components/search/ChatRecordsModal';
import {
  cloneChatUser,
  cloneChatConversation,
  cloneChatMessages,
} from '../src/renderer/src/views/agentlab/cloneChatAdapter';
import { changeInput } from './support/form-controls';
import { usePreviews } from '../src/renderer/src/components/mediaPreviewStore.shared';
import { useGroupMemberRosterOrder } from '../src/renderer/src/lib/groupMemberRosterOrder';

const nativeReads = vi.hoisted(() => vi.fn());
vi.mock('../src/renderer/src/trpc/client', async () => {
  const stub = await import('./browser/clone-conversation.stub');
  const proxy = (path: string[] = []): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) =>
        key === 'query' || key === 'mutate'
          ? (input: unknown, options?: { signal: AbortSignal }) => {
              return Promise.resolve(
                nativeReads(path.join('.'), input, options) ?? { items: [], total: 0 },
              );
            }
          : proxy([...path, String(key)]),
    });
  return { trpc: stub.trpc, client: proxy() };
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  nativeReads.mockReset();
  vi.useRealTimers();
});

it('会话搜索默认浏览全部消息，清空关键词会中止旧搜索并回到全部消息', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  const pending = Promise.withResolvers<{ items: []; cursor: null; hasMore: false }>();
  const browse = vi.fn(
    (input: { filter: { keyword?: string } }, _options: { signal: AbortSignal }) =>
      input.filter.keyword
        ? pending.promise
        : {
            items: [
              {
                msgId: '1',
                msgSeq: '1',
                senderUid: 'fixture',
                senderUin: '',
                senderName: '成员',
                sendTime: '1794528000',
                content: '最近一条消息',
              },
            ],
            cursor: null,
            hasMore: false,
          },
  );
  nativeReads.mockImplementation((path: string, ...args: Parameters<typeof browse>) =>
    path === 'account.browseConversation' ? browse(...args) : undefined,
  );
  try {
    await act(async () => root.render(nativeRecords('')));
    const input = document.querySelector<HTMLInputElement>('[aria-label="搜索本会话"]')!;
    const results = () => document.querySelector<HTMLElement>('.weq-chatrecords-body');
    expect(results()?.textContent).toContain('最近一条消息');
    expect(browse.mock.calls[0]?.[0]).toMatchObject({
      filter: { keyword: undefined, recordType: undefined },
      cursor: undefined,
      limit: 30,
    });
    await act(async () => changeInput(input, '  '));
    expect(browse).toHaveBeenCalledOnce();

    await act(async () => changeInput(input, '合成'));
    expect(browse.mock.lastCall?.[0]).toMatchObject({
      filter: { keyword: '合成' },
      limit: 12,
      firstPage: true,
    });
    expect(results()?.querySelector('[role="status"]')).not.toBeNull();

    await act(async () => changeInput(input, ''));
    expect(browse.mock.calls[1]?.[1].signal.aborted).toBe(true);
    await act(async () => pending.resolve({ items: [], cursor: null, hasMore: false }));
    expect(results()?.textContent).toContain('最近一条消息');
    expect(browse.mock.lastCall?.[0]).toMatchObject({
      filter: { keyword: undefined, recordType: undefined },
      cursor: undefined,
    });
    expect(browse).toHaveBeenCalledTimes(3);
  } finally {
    act(() => root.unmount());
  }
});

it('会话搜索在正式首屏返回前直接显示已有消息，并在换词后仅显示新查询的结果', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  const row = {
    msgId: '1',
    msgSeq: '1',
    senderUid: 'fixture',
    senderUin: '12345',
    sendTime: '1794528000',
    elements: [{ type: 'text', data: { textContent: '聊天页已有的最近消息' } }],
  };
  const firstPage = Promise.withResolvers<{ items: []; cursor: null; hasMore: false }>();
  const filtered = Promise.withResolvers<{
    items: Array<typeof row & { content: string; senderName: string }>;
    cursor: null;
    hasMore: false;
  }>();
  nativeReads.mockImplementation((path: string, input: { filter: { keyword?: string } }) => {
    if (path === 'account.browseConversation')
      return input.filter.keyword ? filtered.promise : firstPage.promise;
  });
  try {
    await act(async () => root.render(nativeRecords('', [row])));
    const body = document.querySelector<HTMLElement>('.weq-chatrecords-body')!;
    const input = document.querySelector<HTMLInputElement>('[aria-label="搜索本会话"]')!;
    expect(body.textContent).toContain('聊天页已有的最近消息');
    expect(body.querySelector('[role="status"]')).toBeNull();
    expect(body.textContent).not.toContain('没有更多了');

    await act(async () => changeInput(input, '合成'));
    expect(body.textContent).not.toContain('聊天页已有的最近消息');
    await act(async () => firstPage.resolve({ items: [], cursor: null, hasMore: false }));
    expect(body.textContent).not.toContain('没有找到相关消息');
    await act(async () =>
      filtered.resolve({
        items: [{ ...row, elements: [], content: '合成命中', senderName: '成员' }],
        cursor: null,
        hasMore: false,
      }),
    );
    expect(body.textContent).toContain('合成命中');
  } finally {
    act(() => root.unmount());
  }
});

it('服务号搜索显示候选截断提示，消息定位保留服务号和消息身份', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const jump = vi.fn();
  const hit = {
    category: 'chatRecord' as const,
    source: 'buddy' as const,
    partition: '90001',
    targetUid: 'service:90001',
    targetUin: '',
    name: '合成服务号',
    count: 1,
  };
  nativeReads.mockImplementation((path: string) =>
    path === 'account.searchConversationRecords'
      ? {
          items: [
            {
              msgId: 'm1',
              msgSeq: '1',
              senderUid: 'service-sender',
              senderUin: '',
              senderName: '',
              sendTime: '1',
              content: '合成正文',
            },
          ],
          total: 1,
          limited: true,
        }
      : path === 'account.searchMore'
        ? { category: 'chatRecord', items: [hit], total: 1, hasMore: false }
        : undefined,
  );
  try {
    await act(async () =>
      root.render(
        h(ChatRecordsModal, {
          initialKeyword: '合成',
          initialHit: hit,
          onClose: vi.fn(),
          onJumpMessage: jump,
        }),
      ),
    );
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    expect(document.body.textContent).toContain('本轮候选已显示完');
    expect(document.body.textContent).not.toContain('没有更多了');
    const message = document.querySelector<HTMLButtonElement>('.weq-chatrecords-msg')!;
    act(() => message.click());
    expect(jump).toHaveBeenCalledWith({
      source: 'buddy',
      targetUid: 'service:90001',
      msgSeq: '1',
      msgId: 'm1',
    });
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('克隆会话默认分页浏览本地消息，清空关键词恢复全部结果', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const user = cloneChatUser('self', '我', '10000');
  const peer = cloneChatUser('peer', '合成好友', '20001', true);
  const conversation = cloneChatConversation({
    target: { kind: 'persona', ownerId: 'peer', sessionId: 's' },
    viewId: 'virtual:clone:search',
    name: peer.displayName,
    peer,
  });
  const messages = cloneChatMessages(
    Array.from({ length: 61 }, (_, index) => ({
      id: `row-${index}`,
      text: index === 60 ? '最新一条消息' : `合成记录 ${index}`,
      ts: index * 1000,
    })),
    conversation.id,
    () => peer,
  );
  try {
    await act(async () =>
      root.render(
        h(ChatRecordsModal, {
          fixed: true,
          initialKeyword: '',
          initialHit: {
            category: 'chatRecord',
            source: 'buddy',
            partition: conversation.id,
            targetUid: conversation.id,
            targetUin: '',
            name: peer.displayName,
            count: messages.length,
          },
          localSource: { conversation, messages, user, onJump: vi.fn() },
          onClose: vi.fn(),
          onJumpMessage: vi.fn(),
        }),
      ),
    );
    const input = document.querySelector<HTMLInputElement>('[aria-label="搜索本会话"]')!;
    const results = () => document.querySelector<HTMLElement>('.weq-chatrecords-msgs');
    expect(document.querySelectorAll('.weq-chatrecords-msg')).toHaveLength(30);
    expect(results()?.textContent).toContain('最新一条消息');
    const list = results()!;
    Object.defineProperties(list, {
      clientHeight: { value: 300 },
      scrollHeight: {
        get: () => (list.querySelectorAll('.weq-chatrecords-msg').length / 30) * 1000,
      },
    });
    list.scrollTop = 700;
    act(() => list.dispatchEvent(new Event('scroll')));
    expect(document.querySelectorAll('.weq-chatrecords-msg')).toHaveLength(60);
    await act(async () => changeInput(input, '合成记录 0'));
    expect(document.querySelectorAll('.weq-chatrecords-msg')).toHaveLength(1);
    expect(results()?.textContent).toContain('合成记录 0');
    await act(async () => changeInput(input, ''));
    expect(results()?.textContent).toContain('最新一条消息');
    expect(nativeReads).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('会话首次搜索越过空批次时更新已查到的日期，查完才显示无结果', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  const cursor = { time: Date.parse('2026-11-18T16:30:00Z') / 1000, rowId: '500' };
  const nextCursor = { time: Date.parse('2026-11-16T17:00:00Z') / 1000, rowId: '250' };
  type ScanPage = { items: []; cursor: typeof cursor; hasMore: true; scannedTime: number };
  const first = Promise.withResolvers<ScanPage>();
  const second = Promise.withResolvers<ScanPage>();
  const last = Promise.withResolvers<{ items: []; cursor: null; hasMore: false }>();
  const browse = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockReturnValueOnce(last.promise);
  nativeReads.mockImplementation((path: string, input: unknown) =>
    path === 'account.browseConversation' ? browse(input) : undefined,
  );
  const status = () => document.querySelector('.weq-chatrecords-body [role="status"]')?.textContent;
  try {
    await act(async () => root.render(nativeRecords()));
    expect(status()).toContain('正在搜索');
    expect(status()).not.toContain('2026-11-19');

    await act(async () =>
      first.resolve({ items: [], cursor, hasMore: true, scannedTime: cursor.time }),
    );
    expect(status()).toContain('2026-11-19');
    await act(async () =>
      second.resolve({
        items: [],
        cursor: nextCursor,
        hasMore: true,
        scannedTime: nextCursor.time,
      }),
    );
    expect(status()).toContain('2026-11-17');
    expect(status()).not.toContain('2026-11-19');
    expect(browse.mock.calls.map(([input]) => input.cursor)).toEqual([
      undefined,
      cursor,
      nextCursor,
    ]);
    expect(document.body.textContent).not.toContain('没有找到相关消息');

    await act(async () => last.resolve({ items: [], cursor: null, hasMore: false }));
    expect(document.body.textContent).toContain('没有找到相关消息');
    expect(status()).toBeUndefined();
    expect(browse).toHaveBeenCalledTimes(3);
  } finally {
    act(() => root.unmount());
  }
});

it('换关键词时中止旧搜索，迟到的空批次不会继续分页', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  const oldPage = Promise.withResolvers<{
    items: [];
    cursor: { time: number; rowId: string };
    hasMore: true;
  }>();
  const browse = vi
    .fn()
    .mockReturnValueOnce(oldPage.promise)
    .mockResolvedValueOnce({
      items: [
        {
          msgId: '1',
          msgSeq: '1',
          senderUid: 'fixture',
          senderUin: '',
          senderName: '',
          sendTime: '1794528000',
          content: '新词命中的正文',
        },
      ],
      cursor: null,
      hasMore: false,
    });
  nativeReads.mockImplementation((path: string, input: unknown, options: unknown) =>
    path === 'account.browseConversation' ? browse(input, options) : undefined,
  );
  try {
    await act(async () => root.render(nativeRecords()));
    const input = document.querySelector<HTMLInputElement>('[aria-label="搜索本会话"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        input,
        '新词',
      );
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(browse.mock.calls[0]?.[1].signal.aborted).toBe(true);
    expect(browse.mock.calls[1]?.[0]).toMatchObject({ filter: { keyword: '新词' } });

    await act(async () =>
      oldPage.resolve({ items: [], cursor: { time: 1794528000, rowId: '500' }, hasMore: true }),
    );
    expect(browse).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain('新词命中的正文');
  } finally {
    act(() => root.unmount());
  }
});

it('切换聊天记录分类时等待新首屏，再按新游标续页', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  const item = (id: string, content: string) => ({
    msgId: id,
    msgSeq: id,
    senderUid: 'fixture',
    senderUin: '',
    senderName: '成员',
    sendTime: '1794528000',
    content,
  });
  const cursor = { time: 1794528000, rowId: '2' };
  const firstPage = Promise.withResolvers<{
    items: ReturnType<typeof item>[];
    cursor: typeof cursor;
    hasMore: boolean;
  }>();
  const browse = vi.fn((input: { filter: { recordType: string }; cursor?: typeof cursor }) => {
    if (input.filter.recordType === 'file')
      return {
        items: [item('3', '文件样本')],
        cursor: { ...cursor, rowId: '3' },
        hasMore: true,
      };
    if (!input.cursor) return firstPage.promise;
    return { items: [item('1', '更早的转发记录')], cursor: null, hasMore: false };
  });
  nativeReads.mockImplementation((path: string, input: Parameters<typeof browse>[0]) =>
    path === 'account.browseConversation' ? browse(input) : undefined,
  );
  const tab = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('[aria-label="消息类型"] button')].find(
      (button) => button.textContent === label,
    )!;
  const forwardCursors = () =>
    browse.mock.calls
      .filter(([{ filter }]) => filter.recordType === 'forward')
      .map(([input]) => input.cursor);
  try {
    await act(async () => root.render(nativeRecords('')));
    await act(async () => tab('文件').click());
    const results = document.querySelector<HTMLDivElement>('.weq-chatrecords-msgs')!;
    // 切换分类后只显示加载提示，滚动区内容暂时不足一屏。
    Object.defineProperties(results, {
      clientHeight: { value: 300 },
      scrollHeight: { value: 300 },
    });
    await act(async () => tab('聊天记录').click());
    expect(forwardCursors()).toEqual([undefined]);

    await act(async () =>
      firstPage.resolve({ items: [item('2', '首屏的转发记录')], cursor, hasMore: true }),
    );
    expect(forwardCursors()).toEqual([undefined, cursor]);
    expect(results.textContent?.match(/首屏的转发记录/g)).toHaveLength(1);
    expect(results.textContent).toContain('更早的转发记录');
  } finally {
    act(() => root.unmount());
  }
});

function nativeRecords(
  initialKeyword = '合成',
  recentRows?: Parameters<typeof ChatRecordsModal>[0]['recentRows'],
) {
  return h(ChatRecordsModal, {
    fixed: true,
    initialKeyword,
    recentRows,
    initialHit: {
      category: 'chatRecord',
      source: 'group',
      partition: '12345',
      targetUid: '12345',
      targetUin: '12345',
      name: '合成群',
      count: 0,
    },
    onClose: vi.fn(),
    onJumpMessage: vi.fn(),
  });
}

async function jumpFromRecord(record: HTMLElement) {
  await act(async () =>
    record.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })),
  );
  await act(async () =>
    [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find((button) => button.textContent?.includes('定位原消息'))!
      .click(),
  );
}

it('跳到原消息后重新打开搜索，恢复筛选、已加载页及滚动位置', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const cursor = { time: 1794528000, rowId: '2' };
  const scannedTime = Date.parse('2026-11-18T16:30:00Z') / 1000;
  const nextCursor = { time: scannedTime, rowId: '1' };
  const item = (id: string) => ({
    msgId: id,
    msgSeq: id,
    senderUid: 'fixture',
    senderUin: '',
    senderName: '',
    sendTime: '1794528000',
    content: `记录 ${id}`,
  });
  const nextPage = Promise.withResolvers<{
    items: ReturnType<typeof item>[];
    cursor: null;
    hasMore: false;
  }>();
  const browse = vi.fn(async (input: { cursor?: typeof cursor }) => {
    if (!input.cursor) return { items: [item('2')], cursor, hasMore: true };
    if (input.cursor.rowId === cursor.rowId)
      return { items: [], cursor: nextCursor, hasMore: true, scannedTime };
    return nextPage.promise;
  });
  const jump = vi.fn();
  nativeReads.mockImplementation((path: string, input: { cursor?: typeof cursor }) =>
    path === 'account.browseConversation' ? browse(input) : undefined,
  );
  const { props } = nativeRecords();
  function Fixture() {
    const [suspended, setSuspended] = useState(false);
    return h(
      'div',
      null,
      h('button', { id: 'reopen', onClick: () => setSuspended(false) }, '重新打开'),
      h(ChatRecordsModal, {
        ...props,
        suspended,
        onJumpMessage: jump,
        onSuspend: () => setSuspended(true),
      }),
    );
  }
  // 浮层内容走 Portal，重开按钮保留在原宿主。
  const host = document.createElement('div');
  document.body.append(host);
  const page = createRoot(host);
  const input = () => document.querySelector<HTMLInputElement>('[aria-label="搜索本会话"]')!;
  const category = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('[aria-label="消息类型"] button')].find(
      (button) => button.textContent === label,
    )!;
  const results = () => document.querySelector<HTMLDivElement>('.weq-chatrecords-msgs')!;
  try {
    await act(async () => page.render(h(Fixture)));
    await act(async () => changeInput(input(), '站点'));
    await act(async () => category('链接/卡片').click());
    Object.defineProperties(results(), {
      clientHeight: { value: 300 },
      scrollHeight: { value: 1000 },
    });
    results().scrollTop = 700;
    await act(async () => results().dispatchEvent(new Event('scroll')));
    expect(document.querySelector('.weq-record-progress')?.textContent).toContain(
      '已查到 2026-11-19',
    );
    expect(browse.mock.lastCall?.[0]).toMatchObject({
      filter: { recordType: 'linkCard', keyword: '站点' },
      cursor: nextCursor,
    });
    await act(async () => nextPage.resolve({ items: [item('1')], cursor: null, hasMore: false }));
    expect(results().textContent).toContain('记录 1');
    results().scrollTop = 700;
    const queries = browse.mock.calls.length;
    await jumpFromRecord(results().querySelector<HTMLElement>('.weq-chatrecords-msg')!);
    expect(jump).toHaveBeenCalledWith(expect.objectContaining({ msgId: '2', targetUid: '12345' }));
    expect(results()).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('#reopen')!.click());
    expect(input().value).toBe('站点');
    expect(category('链接/卡片').getAttribute('aria-current')).toBe('page');
    expect(results().textContent).toContain('记录 1');
    expect(results().scrollTop).toBe(700);
    expect(browse).toHaveBeenCalledTimes(queries);
  } finally {
    act(() => page.unmount());
    host.remove();
  }
});

it('图片、视频封面及表情自动加载，可预览和定位原消息', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', undefined);
  const root = createRoot(document.createElement('div'));
  const { props } = nativeRecords('');
  const jump = vi.fn();
  const item = (recordType?: string) => ({
    msgId: '4',
    msgSeq: '4',
    senderUid: 'u_peer',
    senderUin: '20001',
    senderName: '成员',
    sendTime: '1794528000',
    content: '合成附件',
    elements:
      recordType === 'media'
        ? [
            { type: 'pic', data: { fileName: 'fixture-image.jpg', fileToken: 'image-token' } },
            { type: 'video', data: { fileName: 'preview.webm', fileToken: 'video-token' } },
          ]
        : recordType === 'emoji'
          ? [{ type: 'mface', data: { emojiPackId: 123, marketEmoticonIdHex: 'abc' } }]
          : [{ type: 'file', data: { fileName: 'fixture-file.txt', fileToken: 'file-token' } }],
  });
  const browse = vi.fn((input: { filter: { recordType?: string } }) => ({
    items: [item(input.filter.recordType)],
    cursor: null,
    hasMore: false,
  }));
  nativeReads.mockImplementation((path: string, input: Parameters<typeof browse>[0]) =>
    path === 'account.browseConversation' ? browse(input) : undefined,
  );
  const tab = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('[aria-label="消息类型"] button')].find(
      (button) => button.textContent === label,
    )!;
  try {
    await act(async () => root.render(h(ChatRecordsModal, { ...props, onJumpMessage: jump })));
    await act(async () => tab('图片/视频').click());
    const previews = [
      ...document.querySelectorAll<HTMLButtonElement>('button.weq-record-media-thumbnail'),
    ];
    expect(previews.map((button) => button.getAttribute('aria-label'))).toEqual([
      'fixture-image.jpg',
      'preview.webm',
    ]);
    await act(async () => previews[0]!.click());
    const items = usePreviews.getState().sessions.get(document)?.items;
    expect(items?.map(({ kind }) => kind)).toEqual(['image', 'video']);
    const imageQuery = new URLSearchParams(items?.[0]?.src.split('?')[1]);
    expect(imageQuery.get('v')).toBe('thumb');
    expect(imageQuery.get('intent')).toBe('interactive');
    expect(imageQuery.has('preview')).toBe(false);
    const videoQuery = new URLSearchParams(items?.[1]?.poster?.split('?')[1]);
    expect(videoQuery.get('intent')).toBe('interactive');
    expect(jump).not.toHaveBeenCalled();
    await jumpFromRecord(previews[1]!);
    expect(jump).toHaveBeenCalledWith(expect.objectContaining({ msgId: '4', msgSeq: '4' }));

    await act(async () => tab('表情').click());
    const emoji = document.querySelector<HTMLImageElement>('.weq-record-media-grid img');
    const emojiQuery = new URLSearchParams(emoji?.src.split('?')[1]);
    expect(emojiQuery.get('intent')).toBe('interactive');

    await act(async () => tab('文件').click());
    expect(document.querySelector('.weq-record-media-grid')).toBeNull();
    expect(document.querySelector('.weq-chatrecords-msg')).not.toBeNull();
    expect(browse.mock.calls.map(([input]) => input.filter.recordType)).toEqual([
      undefined,
      'media',
      'emoji',
      'file',
    ]);
  } finally {
    act(() => root.unmount());
  }
});

it('群发送者打开即使用当前排序读取完整名单，按昵称筛选并按身份查消息', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const query = new QueryClient();
  const { props } = nativeRecords('');
  const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'source' };
  nativeReads.mockImplementation((path: string) =>
    path === 'account.groupMemberRoster'
      ? {
          members: [
            {
              member: { uid: 'u_other', uin: '20002', nick: '其他成员', card: '' },
              displayName: '其他成员',
            },
            {
              member: { uid: 'u_peer', uin: '20001', nick: '昵称样本', card: '群名片' },
              displayName: '群名片',
              remark: '联系人备注',
            },
          ],
          total: 2,
        }
      : path === 'account.groupSenderNames'
        ? { rows: [{ name: '旧群名片', senderUin: '20003', senderUid: 'u_legacy' }] }
        : { items: [], cursor: null, hasMore: false },
  );
  function Fixture() {
    const { changeOrder } = useGroupMemberRosterOrder('10001:source', '12345');
    return h(
      'div',
      null,
      h('button', {
        id: 'sort-fixture',
        onClick: () => changeOrder({ sort: 'uin', descending: true, prioritizeAdmins: false }),
      }),
      h(ChatRecordsModal, { ...props, accountBinding: binding }),
    );
  }
  const host = document.createElement('div');
  document.body.append(host);
  const mountedRoot = createRoot(host);
  const options = () => [
    ...document.querySelectorAll<HTMLElement>('.weq-record-sender-options [role="checkbox"]'),
  ];
  try {
    await act(async () =>
      mountedRoot.render(h(QueryClientProvider, { client: query }, h(Fixture))),
    );
    act(() => host.querySelector<HTMLButtonElement>('#sort-fixture')!.click());
    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="全部发送者"]')!;
    await act(async () => {
      trigger.focus();
      trigger.click();
    });
    expect(nativeReads).toHaveBeenCalledWith(
      'account.groupMemberRoster',
      {
        ...binding,
        groupCode: '12345',
        limit: 'all',
        sort: 'uin',
        descending: true,
        prioritizeAdmins: false,
      },
      expect.anything(),
    );
    await act(async () => {
      await vi.waitFor(() => expect(query.isFetching()).toBe(0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(options().map((option) => option.textContent)).toEqual(['其他成员', '群名片']);
    const input = document.querySelector<HTMLInputElement>('[aria-label="查找发送者"]')!;
    expect(document.activeElement).toBe(input);
    await act(async () => changeInput(input, '联系人备注'));
    expect(options().map((option) => option.textContent)).toEqual(['群名片']);
    await act(async () => changeInput(input, '昵称样本'));
    expect(options().map((option) => option.textContent)).toEqual(['群名片']);
    const segments = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '[aria-label="发送者查找范围"] [role="radio"]',
      ),
    ];
    expect(
      segments.map((button) => [button.textContent, button.getAttribute('aria-checked')]),
    ).toEqual([
      ['仅当前称呼', 'true'],
      ['包含历史称呼', 'false'],
    ]);
    await act(async () => changeInput(input, '旧群名片'));
    expect(nativeReads).not.toHaveBeenCalledWith(
      'account.groupSenderNames',
      expect.anything(),
      expect.anything(),
    );
    await act(async () => segments[1]!.click());
    expect(segments[1]!.getAttribute('aria-checked')).toBe('true');
    await act(async () => new Promise((resolve) => setTimeout(resolve, 220)));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(options().some((option) => option.textContent?.includes('旧群名片'))).toBe(true);
    expect(nativeReads).toHaveBeenCalledWith(
      'account.groupSenderNames',
      { ...binding, groupCode: '12345', keyword: '旧群名片' },
      expect.anything(),
    );
    await act(async () => segments[0]!.click());
    expect(options()).toHaveLength(0);
    await act(async () => changeInput(input, '昵称样本'));
    expect(
      nativeReads.mock.calls.filter(([path]) => path === 'account.browseConversation'),
    ).toHaveLength(1);
    await act(async () => options()[0]!.click());
    expect(nativeReads).toHaveBeenCalledWith(
      'account.browseConversation',
      expect.objectContaining({
        ...binding,
        filter: expect.objectContaining({ senders: ['20001'] }),
      }),
      expect.anything(),
    );
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(trigger);
  } finally {
    act(() => mountedRoot.unmount());
    query.clear();
    host.remove();
  }
});

it('会话搜索的消息菜单显示原消息元数据，引用和多选转发保留确切对象', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  const time = String(Date.parse('2026-11-27T16:05:06Z') / 1000);
  const makeHit = (id: string, seq: string) => ({
    msgId: id,
    msgSeq: seq,
    clientSeq: String(Number(seq) + 10),
    senderUid: 'u_peer',
    senderUin: '20001',
    senderName: '成员',
    sendTime: time,
    content: `合成结果 ${id}`,
    elements: [{ type: 'text', data: { textContent: `合成结果 ${id}` } }],
  });
  const items = [
    { ...makeHit('920', '35'), source: 'roaming', sourceFormat: 'native' },
    makeHit('918', '32'),
    makeHit('910', '14'),
  ];
  nativeReads.mockImplementation((path: string) =>
    path === 'account.browseConversation' ? { items, cursor: null, hasMore: false } : undefined,
  );
  const peer = {
    id: 'u_peer',
    kind: 'human' as const,
    username: 'u_peer',
    identityLabel: 'QQ',
    identityValue: '20001',
    displayName: '成员',
    avatarUrl: null,
  };
  const { props } = nativeRecords();
  const onSuspend = vi.fn();
  const quote = vi.fn();
  const forward = vi.fn();
  const button = (label: string) => {
    const entry = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (item) => (item.getAttribute('aria-label') ?? item.textContent?.trim()) === label,
    );
    expect(entry, label).toBeDefined();
    return entry!;
  };
  const open = async (record: HTMLElement) =>
    act(async () =>
      record.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })),
    );
  try {
    await act(async () =>
      root.render(
        h(ChatRecordsModal, {
          ...props,
          initialHit: { ...props.initialHit, source: 'buddy', targetUid: peer.id },
          onSuspend,
          actions: {
            conversation: {
              type: 'direct',
              id: peer.id,
              otherUser: peer,
              group: null,
              members: [],
              updatedAt: '',
              lastMessage: null,
              unreadCount: 0,
            },
            quote,
            forward,
          },
        }),
      ),
    );
    const rows = [...document.querySelectorAll<HTMLElement>('.weq-chatrecords-msg')];
    expect(rows).toHaveLength(3);
    await open(rows[0]!);
    const menu = document.querySelector<HTMLElement>('[aria-label="消息操作"]')!;
    expect(menu.textContent).toContain('2026-11-28 00:05:06');
    expect(menu.textContent).toContain('QQ 原生漫游');
    expect(button('复制消息序号 35')).toBeTruthy();
    expect(button('显示 Markdown')).toBeTruthy();
    expect(menu.textContent).not.toMatch(/撤回|本地删除|\+1|更多表情/);
    await act(async () => button('引用').click());
    expect(onSuspend).toHaveBeenCalledOnce();
    expect(quote).toHaveBeenCalledWith(
      expect.objectContaining({
        msgId: '920',
        msgSeq: '35',
        clientSeq: '45',
        conversationId: peer.id,
      }),
    );
    await open(rows[0]!);
    await act(async () => button('多选').click());
    await act(async () =>
      rows[2]!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }),
      ),
    );
    const selection = document.querySelector<HTMLElement>('[aria-label="消息多选操作"]')!;
    expect(selection.textContent).toContain('3');
    await act(async () =>
      selection.querySelector<HTMLButtonElement>('[aria-label="转发"]')!.click(),
    );
    expect(forward.mock.lastCall?.[0].map((row: { id: string }) => row.id)).toEqual([
      '910',
      '918',
      '920',
    ]);
  } finally {
    act(() => root.unmount());
  }
});
