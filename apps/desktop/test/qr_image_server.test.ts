import QRCode from 'qrcode';
import { describe, expect, it } from 'vitest';
import { decodeQrFromImageBytes, decodeQrFromImageSource } from '../src/main/qr_image';
import { setupImageWorker } from './support/image-worker';

setupImageWorker();

describe('服务端图片二维码识别（imageWorker + sharp 解码链路）', () => {
  it('能从真实 PNG 字节与 data: URL 识别二维码', async () => {
    const png = await QRCode.toBuffer('https://example.invalid/weq-server-qr', {
      type: 'png',
      width: 240,
      margin: 4,
    });
    const result = await decodeQrFromImageBytes(png);
    expect(result.codes).toHaveLength(1);
    expect(result.codes[0]).toMatchObject({
      data: 'https://example.invalid/weq-server-qr',
      kind: 'url',
      url: 'https://example.invalid/weq-server-qr',
    });

    const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
    const fromDataUrl = await decodeQrFromImageSource(dataUrl);
    expect(fromDataUrl.codes.map((item) => item.data)).toEqual([
      'https://example.invalid/weq-server-qr',
    ]);
  });

  it('默认拒绝未开启 allowLocalPath 的任意本机路径请求', async () => {
    await expect(decodeQrFromImageSource('/etc/hosts')).rejects.toThrow('暂不支持读取该图片地址');
  });
});
