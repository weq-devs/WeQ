/**
 * 图片复制。为什么不让渲染层自己取字节：灯箱的 `src` 可能是 `weq-media://` 代理地址，主进程用
 * `net.fetch` 走注册过的自定义 scheme 最稳；CDN 直链也一并能取。`blob:` 只活在
 * 渲染层，灯箱用已解码的图像生成 PNG。
 */

interface MediaExportResult {
  ok: boolean;
  error?: string;
}

async function imageToPng(
  image: CanvasImageSource,
  width: number,
  height: number,
  ownerDocument: Document,
): Promise<Blob> {
  const canvas = ownerDocument.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('图片转换失败');
  context.drawImage(image, 0, 0);
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (result) => (result ? resolve(result) : reject(new Error('图片转换失败'))),
      'image/png',
    ),
  );
}

export async function exportMedia(
  source: { url: string; previewImage?: HTMLImageElement | null },
  ownerDocument: Document = document,
  richClipboard?: { text: string; html: string },
): Promise<MediaExportResult> {
  const invoke = window.electron?.ipcRenderer?.invoke;
  const blobUrl = source.url.startsWith('blob:');
  if (!invoke || blobUrl || richClipboard) {
    try {
      const clipboard =
        ownerDocument === document
          ? navigator.clipboard
          : ownerDocument.defaultView?.navigator.clipboard;
      const Item =
        ownerDocument === document
          ? typeof ClipboardItem === 'undefined'
            ? undefined
            : ClipboardItem
          : ownerDocument.defaultView?.ClipboardItem;
      if (!clipboard?.write || !Item)
        throw new Error('当前浏览器不支持图片剪贴板，请使用 HTTPS 或桌面端');
      // 把异步取图交给 ClipboardItem，保留点击时的用户激活。
      const png = (async () => {
        const preview = source.previewImage;
        // 页面允许 <img> 显示本地 Blob，复制时复用已解码的图像。
        if (blobUrl && preview?.complete && preview.naturalWidth && preview.naturalHeight)
          return imageToPng(preview, preview.naturalWidth, preview.naturalHeight, ownerDocument);
        const response = await fetch(source.url);
        if (!response.ok) throw new Error('图片读取失败');
        const blob = await response.blob();
        if (blob.type === 'image/png') return blob;
        const image = await createImageBitmap(blob);
        try {
          return await imageToPng(image, image.width, image.height, ownerDocument);
        } finally {
          image.close();
        }
      })();
      // 剪贴板权限先被拒绝时，取图仍可能稍后失败；避免留下未处理的拒绝。
      void png.catch(() => {});
      await clipboard.write([
        new Item({
          'image/png': png,
          ...(richClipboard
            ? {
                'text/plain': new Blob([richClipboard.text], { type: 'text/plain' }),
                'text/html': new Blob([richClipboard.html], { type: 'text/html' }),
              }
            : {}),
        }),
      ]);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : '复制图片失败' };
    }
  }
  try {
    const result = (await invoke('media:export', {
      url: source.url,
      mode: 'clipboard',
    })) as MediaExportResult | undefined;
    return result ?? { ok: false, error: '复制图片失败' };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '导出失败' };
  }
}
