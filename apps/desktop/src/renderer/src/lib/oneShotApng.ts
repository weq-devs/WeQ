const PNG_SIGNATURE = 0x89504e470d0a1a0an;
const ANIMATION_CONTROL = 0x6163544c;
const FRAME_CONTROL = 0x6663544c;
const IMAGE_END = 0x49454e44;

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return ~crc >>> 0;
}

/** QQ 商城预览通常循环播放。改为一轮，并读取这一轮的实际时长。 */
export function prepareOneShotApng(bytes: ArrayBuffer): number {
  const view = new DataView(bytes);
  if (view.byteLength < 8 || view.getBigUint64(0) !== PNG_SIGNATURE)
    throw new Error('入群特效素材不是 PNG');

  let controlOffset: number | undefined;
  let duration = 0;
  let frameCount = 0;
  for (let offset = 8; offset + 12 <= view.byteLength; ) {
    const length = view.getUint32(offset);
    const type = view.getUint32(offset + 4);
    const next = offset + 12 + length;
    if (next > view.byteLength) throw new Error('入群特效 PNG 数据不完整');
    if (type === ANIMATION_CONTROL && length === 8) controlOffset = offset;
    if (type === FRAME_CONTROL && length === 26) {
      const numerator = view.getUint16(offset + 28);
      const denominator = view.getUint16(offset + 30) || 100;
      duration += numerator ? (1000 * numerator) / denominator : 100;
      frameCount++;
    }
    if (type === IMAGE_END) {
      if (controlOffset === undefined && frameCount === 0) return 2700;
      if (
        controlOffset === undefined ||
        frameCount === 0 ||
        frameCount !== view.getUint32(controlOffset + 8)
      )
        throw new Error('入群特效 APNG 帧数不完整');
      view.setUint32(controlOffset + 12, 1);
      view.setUint32(controlOffset + 16, crc32(new Uint8Array(bytes, controlOffset + 4, 12)));
      return Math.ceil(duration);
    }
    offset = next;
  }
  throw new Error('入群特效 PNG 缺少结束块');
}
