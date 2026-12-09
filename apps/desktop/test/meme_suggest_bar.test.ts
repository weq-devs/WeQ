// @vitest-environment happy-dom

import { act, createElement as h, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemeSuggestBar } from '../src/renderer/src/components/memeSuggest/MemeSuggestBar';
import { RendererErrorBoundary } from '../src/renderer/src/components/RendererErrorBoundary';

const memeItems = {
  哈哈: [
    {
      id: 'meme-ha-1',
      url: 'https://example.invalid/ha1.gif',
      thumbUrl: 'https://example.invalid/ha1-thumb.png',
      md5: 'aabbccdd',
      width: 240,
      height: 240,
      size: 12345,
      thumbWidth: 64,
      thumbHeight: 64,
    },
  ],
  好的: [
    {
      id: 'meme-ok-1',
      url: 'https://example.invalid/ok1.gif',
      thumbUrl: 'https://example.invalid/ok1-thumb.png',
      md5: 'eeff0011',
      width: 240,
      height: 240,
      size: 12345,
      thumbWidth: 64,
      thumbHeight: 64,
    },
  ],
};

vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    account: {
      memeSuggest: {
        search: {
          useQuery: ({ keyword }: { keyword: string }) => ({
            data:
              keyword in memeItems
                ? {
                    unavailable: false,
                    items: memeItems[keyword as keyof typeof memeItems],
                  }
                : undefined,
          }),
        },
      },
    },
  },
}));

describe('输入联想梗图条', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it('命中关键词时不触发无限重渲染，清空时播放退场，切会话立即收起', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ words: ['哈哈', '好的'] }),
      }),
    );

    const listeners = new Set<(text: string) => void>();
    let currentText = '哈哈';
    const subscribeText = (listener: (text: string) => void) => {
      listeners.add(listener);
      listener(currentText);
      return () => {
        listeners.delete(listener);
      };
    };
    const pushText = (text: string) => {
      currentText = text;
      for (const listener of listeners) listener(text);
    };

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onSendMeme = vi.fn(async () => {});

    const renderBar = (scope: string) =>
      act(async () => {
        root.render(
          h(
            StrictMode,
            null,
            h(RendererErrorBoundary, null, h(MemeSuggestBar, { subscribeText, onSendMeme, scope })),
          ),
        );
        await Promise.resolve();
      });

    await renderBar('direct:1001');
    await act(async () => {
      vi.advanceTimersByTime(450);
    });

    expect(host.textContent).not.toContain('界面遇到异常');
    expect(host.querySelector('.weq-meme-suggest')).not.toBeNull();
    expect(host.querySelectorAll('.weq-meme-suggest-item')).toHaveLength(1);

    // 清空输入：先进入退场状态，再在退场结束后卸载。
    await act(async () => {
      pushText('');
      vi.advanceTimersByTime(450);
    });
    expect(host.querySelector('.weq-meme-suggest.is-closing')).not.toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(host.querySelector('.weq-meme-suggest')).toBeNull();

    // 再次命中并在退场期间切换会话：旧会话退场残留立即清空。
    await act(async () => {
      pushText('好的');
      vi.advanceTimersByTime(450);
    });
    expect(host.querySelector('.weq-meme-suggest')).not.toBeNull();

    await act(async () => {
      pushText('');
      vi.advanceTimersByTime(450);
    });
    expect(host.querySelector('.weq-meme-suggest.is-closing')).not.toBeNull();

    await renderBar('direct:1002');
    expect(host.querySelector('.weq-meme-suggest')).toBeNull();

    act(() => root.unmount());
  });
});
