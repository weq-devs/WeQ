import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import QRCode from 'qrcode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  classifyQrContent,
  decodeQrFromRgba,
  flattenAlphaOnWhite,
  parseWifiQr,
} from '../src/shared/qr_decode';
import { MediaPreview, type PreviewMedia } from '../src/renderer/src/components/MediaPreview';
import { QrResultModalHost } from '../src/renderer/src/components/QrResultModalHost';
import { MessageContextMenu } from '../src/renderer/src/im-template/template/messageContextMenu';
import { messageMediaTarget } from '../src/renderer/src/lib/messageMediaTarget';
import { useToast } from '../src/renderer/src/components/Toast.shared';

const mocks = vi.hoisted(() => ({
  scanImage: vi.fn(),
  openExternal: vi.fn(async () => ({ ok: true })),
}));

vi.mock('../src/renderer/src/hooks/useExportSavePolicy', () => ({
  useExportSavePolicy: () => ({
    binding: null,
    settings: { isLoading: false },
    isCurrent: () => true,
    policy: { mode: 'before' },
  }),
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    backgroundTasks: {
      onTaskPage: {
        subscribe: (_: unknown, handler: { onData(id: string): void }) => {
          handler.onData('qr-test-page');
          return { unsubscribe() {} };
        },
      },
    },
    qrScan: {
      scanImage: { mutate: mocks.scanImage },
    },
    help: {
      openExternal: { mutate: mocks.openExternal },
    },
  },
  trpc: {
    useUtils: () => ({}),
    account: {
      getGroupAlbumAccessState: { useQuery: () => ({ data: undefined }) },
      ocrCacheLookup: { useQuery: () => ({ data: undefined }) },
      ocrChatImage: { useMutation: () => ({ mutateAsync: vi.fn() }) },
    },
  },
}));

/** 用 qrcode 模块直接生成无依赖的合成 RGBA 二维码位图，用于真实解码回路验证。 */
function renderQrRgba(
  text: string,
  options: { scale?: number; margin?: number; transparentBg?: boolean } = {},
) {
  const qr = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const scale = options.scale ?? 6;
  const margin = options.margin ?? 4;
  const modules = qr.modules.size;
  const size = (modules + margin * 2) * scale;
  const rgba = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const mx = Math.floor(x / scale) - margin;
      const my = Math.floor(y / scale) - margin;
      const dark =
        mx >= 0 && my >= 0 && mx < modules && my < modules && qr.modules.get(my, mx) === 1;
      const offset = (y * size + x) * 4;
      if (dark) {
        rgba[offset] = 0;
        rgba[offset + 1] = 0;
        rgba[offset + 2] = 0;
        rgba[offset + 3] = 255;
      } else {
        rgba[offset] = 255;
        rgba[offset + 1] = 255;
        rgba[offset + 2] = 255;
        rgba[offset + 3] = options.transparentBg ? 0 : 255;
      }
    }
  }
  return { rgba, width: size, height: size };
}

function stitchHorizontal(
  left: { rgba: Uint8ClampedArray; width: number; height: number },
  right: { rgba: Uint8ClampedArray; width: number; height: number },
  gap = 32,
) {
  const width = left.width + gap + right.width;
  const height = Math.max(left.height, right.height);
  const rgba = new Uint8ClampedArray(width * height * 4);
  rgba.fill(255);
  const blit = (
    src: { rgba: Uint8ClampedArray; width: number; height: number },
    offsetX: number,
  ) => {
    for (let y = 0; y < src.height; y += 1) {
      for (let x = 0; x < src.width; x += 1) {
        const si = (y * src.width + x) * 4;
        const di = (y * width + (offsetX + x)) * 4;
        rgba[di] = src.rgba[si]!;
        rgba[di + 1] = src.rgba[si + 1]!;
        rgba[di + 2] = src.rgba[si + 2]!;
        rgba[di + 3] = src.rgba[si + 3]!;
      }
    }
  };
  blit(left, 0);
  blit(right, left.width + gap);
  return { rgba, width, height };
}

describe('qr_decode 核心解码与分类', () => {
  it('能准确识别单码链接、透明背景码与同一张图里的多个二维码', () => {
    const single = renderQrRgba('https://example.invalid/weq?from=qr');
    const singleResult = decodeQrFromRgba(single.rgba, single.width, single.height);
    expect(singleResult.codes).toHaveLength(1);
    expect(singleResult.codes[0]).toMatchObject({
      data: 'https://example.invalid/weq?from=qr',
      kind: 'url',
      url: 'https://example.invalid/weq?from=qr',
    });

    const transparent = renderQrRgba('WIFI:T:WPA;S:WeQ\\;Lab;P:pass\\:123;H:true;;', {
      transparentBg: true,
    });
    const flattened = flattenAlphaOnWhite(transparent.rgba);
    const wifiResult = decodeQrFromRgba(flattened, transparent.width, transparent.height);
    expect(wifiResult.codes).toHaveLength(1);
    expect(wifiResult.codes[0]?.wifi).toEqual({
      ssid: 'WeQ;Lab',
      password: 'pass:123',
      security: 'WPA',
      hidden: true,
    });

    const combined = stitchHorizontal(
      renderQrRgba('https://example.invalid/one'),
      renderQrRgba('plain-qr-payload-two'),
    );
    const multi = decodeQrFromRgba(combined.rgba, combined.width, combined.height);
    expect(multi.codes.map((item) => item.data).sort()).toEqual([
      'https://example.invalid/one',
      'plain-qr-payload-two',
    ]);
  });

  it('只将 http(s) 识别为可打开链接，拒绝 javascript: / file: 协议', () => {
    expect(classifyQrContent('javascript:alert(1)')).toEqual({ kind: 'text' });
    expect(classifyQrContent('file:///etc/passwd')).toEqual({ kind: 'text' });
    expect(classifyQrContent('mailto:test@example.invalid')).toEqual({ kind: 'mailto' });
    expect(parseWifiQr('WIFI:T:nopass;S:Guest;;')).toEqual({
      ssid: 'Guest',
      password: '',
      security: 'nopass',
      hidden: false,
    });
  });
});

describe('预览与消息菜单二维码交互', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.scanImage.mockReset();
    mocks.openExternal.mockReset();
    mocks.openExternal.mockResolvedValue({ ok: true });
    useToast.setState({ toasts: [], leaving: [] });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('IntersectionObserver', undefined);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('图片预览支持识别二维码，迟到结果不会覆盖下一张图', async () => {
    let finishFirst!: (value: unknown) => void;
    mocks.scanImage
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({
        codes: [
          {
            data: 'https://example.invalid/next',
            kind: 'url',
            url: 'https://example.invalid/next',
            bounds: { x: 2, y: 2, width: 20, height: 20 },
          },
        ],
        imageWidth: 40,
        imageHeight: 40,
      });

    const items: PreviewMedia[] = [
      { key: 'a', src: 'weq-media://pic?t=1&name=a.png', kind: 'image', title: '图A' },
      { key: 'b', src: 'weq-media://pic?t=2&name=b.png', kind: 'image', title: '图B' },
    ];
    act(() => root.render(h(MediaPreview, { items, onClose: vi.fn() })));
    const img = () => document.querySelector<HTMLImageElement>('.weq-lightbox-image')!;
    act(() => img().dispatchEvent(new Event('load')));

    const scanBtn = () => document.querySelector<HTMLButtonElement>('[aria-label="识别二维码"]')!;
    expect(scanBtn()).not.toBeNull();
    expect(scanBtn().disabled).toBe(false);

    await act(async () => scanBtn().click());
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="下一项媒体"]')!.click());
    act(() => img().dispatchEvent(new Event('load')));

    await act(async () =>
      finishFirst({
        codes: [
          {
            data: 'stale-qr',
            kind: 'text',
            bounds: { x: 0, y: 0, width: 10, height: 10 },
          },
        ],
        imageWidth: 20,
        imageHeight: 20,
      }),
    );
    expect(document.querySelector('.weq-qr-panel')).toBeNull();

    await act(async () => scanBtn().click());
    const panel = document.querySelector('.weq-qr-panel');
    expect(panel?.textContent).toContain('https://example.invalid/next');
    await act(async () =>
      panel!.querySelector<HTMLButtonElement>('[title="在浏览器中打开链接"]')!.click(),
    );
    expect(mocks.openExternal).toHaveBeenCalledWith({ url: 'https://example.invalid/next' });
  });

  it('聊天图片右键菜单出现「识别二维码」并能弹出结果面板', async () => {
    mocks.scanImage.mockResolvedValue({
      codes: [
        {
          data: 'hello-from-menu',
          kind: 'text',
          bounds: { x: 0, y: 0, width: 16, height: 16 },
        },
      ],
      imageWidth: 32,
      imageHeight: 32,
    });
    const message = {
      id: 'm1',
      msgId: '101',
      conversationId: 'u_peer',
      senderId: 'u_peer',
      senderName: '好友',
      text: '[图片]',
      createdAt: '2026-12-03T00:00:00.000Z',
      qqElements: [{ type: 'pic', data: { fileName: 'qr.png', fileToken: 'tok1' } }],
    };
    const target = messageMediaTarget(message)!;
    const onClose = vi.fn();

    act(() =>
      root.render(
        h(
          'div',
          null,
          h(MessageContextMenu, {
            state: { message, x: 10, y: 10, mediaTarget: target },
            onCopy: vi.fn(),
            onClose,
          }),
          h(QrResultModalHost),
        ),
      ),
    );

    const qrButton = document.querySelector<HTMLButtonElement>('[aria-label="识别二维码"]');
    expect(qrButton).not.toBeNull();
    await act(async () => qrButton!.click());
    expect(onClose).toHaveBeenCalledOnce();
    expect(document.querySelector('.weq-qr-panel')?.textContent).toContain('hello-from-menu');
  });
});
