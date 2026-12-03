import { z } from 'zod/v3';
import { decodeQrFromImageSource } from '../../qr_image';
import { procedure, router } from '../trpc';

/** 图片二维码识别（支持协议 URL、同源媒体路由、HTTPS 图片与 data: URL，不接受任意本机路径）。 */
export const qrScanRouter = router({
  scanImage: procedure
    .input(
      z.object({
        src: z.string().min(1),
      }),
    )
    .mutation(async ({ input }) => decodeQrFromImageSource(input.src)),
});
