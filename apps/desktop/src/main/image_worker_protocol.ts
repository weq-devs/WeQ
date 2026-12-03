export const PREVIEW_MAX_SIDE = 512;
export const QR_DECODE_MAX_SIDE = 2048;

export type ImageRequest =
  | { operation: 'metadata'; input: Uint8Array | string; maxPixels: number }
  | { operation: 'preview'; input: Uint8Array; maxPixels: number; preserveAnimation: boolean }
  | { operation: 'rgba'; input: Uint8Array; maxPixels: number; maxSide?: number };

export interface ImageMetadata {
  width?: number;
  height?: number;
  pageHeight?: number;
  pages?: number;
}

export interface ImageRgba {
  width: number;
  height: number;
  data: Uint8Array;
}

export type ImageResult = Buffer | ImageMetadata | ImageRgba;
export type ImageReply = { id: number } & ({ result: ImageResult } | { error: string });
