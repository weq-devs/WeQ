import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GuildCommentsDialog } from '../src/renderer/src/components/GuildCommentsDialog';

const rpc = vi.hoisted(() => ({
  comments: vi.fn(),
  replies: vi.fn(),
  preview: vi.fn(),
  useQueryResult: undefined as unknown,
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      guild: {
        comments: { query: rpc.comments },
        replies: { query: rpc.replies },
      },
    },
  },
  trpc: {
    account: {
      guild: {
        members: {
          useQuery: () => ({
            data: undefined,
            isInitialLoading: false,
            isError: false,
            error: null,
          }),
        },
        comments: {
          useQuery: () => ({
            data: rpc.useQueryResult,
            isInitialLoading: false,
            isError: false,
            error: null,
            refetch: vi.fn(),
          }),
        },
      },
    },
    useUtils: () => ({}),
  },
}));
vi.mock('../src/renderer/src/components/mediaPreviewStore.shared', () => ({
  openMediaPreview: rpc.preview,
}));
vi.mock('../src/renderer/src/components/QqAvatar', () => ({
  QqAvatar: ({ url }: { url?: string | null }) =>
    url ? createElement('img', { src: url, alt: '' }) : createElement('span'),
}));
vi.mock('../src/renderer/src/components/FaceEmoji', () => ({
  FaceEmoji: () => createElement('span', { 'data-face': true }),
}));
vi.mock('../src/renderer/src/components/Dialog', () => ({
  Modal: ({ children }: { children: ReactNode }) => createElement('div', null, children),
}));

const binding = { expectedAccountUin: '12345', expectedAccountConfigId: 'test' };
const target = { guildId: '5913863', feedId: 'B_post', title: '帖子标题' };

function mount() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(createElement(GuildCommentsDialog, { target, binding, onClose: vi.fn() })));
  return {
    host,
    close: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  rpc.preview.mockReset();
  rpc.replies.mockResolvedValue({ items: [], total: 0, next: null });
  const useQueryResult = {
    total: 2,
    next: null,
    items: [
      {
        id: 'c_root',
        author: { id: '1', name: '冷语枫', avatarUrl: 'https://thirdqq.qlogo.cn/a' },
        time: 1_795_006_401_000,
        content: [
          { type: 'text', text: '你好' },
          { type: 'mention', text: '@频道助手' },
          { type: 'emoji', id: 325 },
          { type: 'image', url: 'https://channel.qpic.cn/a/0' },
        ],
        replyCount: 3,
        replies: [
          {
            id: 'r_one',
            author: { id: '2', name: '凡', avatarUrl: '' },
            targetName: '冷语枫',
            time: 1_795_006_500_000,
            content: [{ type: 'text', text: '收到' }],
          },
        ],
        nextReply: { commentId: 'c_root', attachInfo: 'attach', previousIds: ['r_one'] },
      },
      {
        id: 'c_second',
        author: { id: '3', name: '深藏Blue', avatarUrl: '' },
        time: 1_795_000_000_000,
        content: [{ type: 'text', text: '蹲蹲' }],
        replyCount: 0,
        replies: [],
        nextReply: null,
      },
    ],
  };
  rpc.useQueryResult = useQueryResult;
});

afterEach(() => vi.unstubAllGlobals());

describe('频道评论弹窗', () => {
  it('渲染评论、图片入口和楼中楼指向', () => {
    const f = mount();
    try {
      const rows = f.host.querySelectorAll('.weq-guild-comment');
      expect(rows).toHaveLength(2);
      expect(rows[0]!.textContent).toContain('冷语枫');
      expect(rows[0]!.textContent).toContain('@频道助手');
      expect(rows[0]!.querySelector('.weq-guild-comment-reply-to')?.textContent).toBe('回复');
      expect(rows[0]!.querySelectorAll('.weq-guild-comment-image')).toHaveLength(1);
      expect(rows[0]!.querySelector('[data-face]')).not.toBeNull();
      // 首条评论默认只露出第一条回复，并提示可展开。
      expect(f.host.querySelectorAll('.weq-guild-reply')).toHaveLength(1);
      expect(f.host.querySelector('.weq-guild-comment-reply-actions')?.textContent).toContain(
        '展开 3 条回复',
      );

      act(() =>
        f.host.querySelector<HTMLButtonElement>('.weq-guild-comment-reply-actions button')!.click(),
      );
      expect(f.host.querySelector('.weq-guild-comment-reply-actions')?.textContent).toContain(
        '收起回复',
      );
      // 剩余 2 条回复由分页接口补齐。
      expect(f.host.querySelector('.weq-guild-comment-reply-actions')?.textContent).toContain(
        '继续加载回复',
      );

      act(() => f.host.querySelector<HTMLButtonElement>('.weq-guild-comment-image')!.click());
      expect(rpc.preview).toHaveBeenCalledWith({
        items: [
          { key: 'https://channel.qpic.cn/a/0', kind: 'image', src: 'https://channel.qpic.cn/a/0' },
        ],
      });
    } finally {
      f.close();
    }
  });

  it('展开后继续拉取剩余回复并按批追加', async () => {
    rpc.replies.mockResolvedValue({
      items: [
        {
          id: 'r_two',
          author: { id: '4', name: '凡', avatarUrl: '' },
          targetName: '',
          time: 1_795_006_600_000,
          content: [{ type: 'text', text: '第二条' }],
        },
      ],
      total: 3,
      next: null,
    });
    const f = mount();
    try {
      act(() =>
        f.host.querySelector<HTMLButtonElement>('.weq-guild-comment-reply-actions button')!.click(),
      );
      const load = [
        ...f.host.querySelectorAll<HTMLButtonElement>('.weq-guild-comment-reply-actions button'),
      ][1]!;
      await act(async () => load.click());
      expect(rpc.replies).toHaveBeenCalledWith({
        ...binding,
        guild: target.guildId,
        feed: target.feedId,
        cursor: { commentId: 'c_root', attachInfo: 'attach', previousIds: ['r_one'] },
      });
      expect(f.host.querySelectorAll('.weq-guild-reply')).toHaveLength(2);
      expect(f.host.textContent).toContain('第二条');
    } finally {
      f.close();
    }
  });
});
