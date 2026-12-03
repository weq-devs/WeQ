/**
 * TDID SDK 用的 XXTEA（带长度尾词的变体）+ Base64。
 *
 * 对齐 `TDID-SAAS-buildSign-2.5.6` 里的 `na` / `nr` / `nE`：
 * - `toWords(data, true)` 把 UTF-8 字节按小端打包成 32 位字，**末尾再压入字节长度**；
 * - 加密轮数 `6 + 52 / 字数`；
 * - 输出**不做长度裁剪**，直接整字转字节再 Base64（`nE(..., false)`）。
 *
 * 密钥短于 16 字节时补零到 4 个字（`nS(na(key, false))`）。
 */

const DELTA = 0x9e3779b9;

/** JS 的 `<<` / `>>>` 都会先 ToInt32；这里统一按 32 位无符号模拟。 */
function toU32(value: number): number {
  return value >>> 0;
}

function toWords(data: Buffer, withLength: boolean): number[] {
  const words = Math.ceil(data.length / 4);
  const out = new Array<number>(words + (withLength ? 1 : 0)).fill(0);
  for (let i = 0; i < data.length; i += 1) {
    out[i >> 2] = (out[i >> 2]! | (data[i]! << ((i & 3) * 8))) >>> 0;
  }
  if (withLength) out[words] = data.length;
  return out;
}

function wordsToBuffer(words: readonly number[]): Buffer {
  const out = Buffer.alloc(words.length * 4);
  for (let i = 0; i < words.length; i += 1) {
    out.writeUInt32LE(toU32(words[i]!), i * 4);
  }
  return out;
}

function keyWords(key: Buffer): number[] {
  const words = toWords(key, false);
  while (words.length < 4) words.push(0);
  return words.slice(0, 4);
}

/** `((z >>> 5 ^ y << 2) + (y >>> 3 ^ z << 4)) ^ ((sum ^ y) + (k[(p & 3) ^ e] ^ z))` */
function mix(
  sum: number,
  y: number,
  z: number,
  p: number,
  e: number,
  k: readonly number[],
): number {
  const a = toU32((z >>> 5) ^ (y << 2));
  const b = toU32((y >>> 3) ^ (z << 4));
  const c = toU32(sum ^ y);
  const d = toU32(k[(p & 3) ^ e]! ^ z);
  return toU32(toU32(a + b) ^ toU32(c + d));
}

/** 加密：输出长度是 4 的整数倍（含尾词），不做裁剪。 */
export function xxteaEncrypt(data: Buffer, key: Buffer): Buffer {
  const words = toWords(data, true);
  const total = words.length;
  const last = total - 1;
  const k = keyWords(key);
  let sum = 0;
  let z = words[last]!;
  for (let round = 0; round < 6 + Math.floor(52 / total); round += 1) {
    sum = toU32(sum + DELTA);
    const e = (sum >>> 2) & 3;
    for (let p = 0; p < last; p += 1) {
      const y = words[p + 1]!;
      words[p] = toU32(words[p]! + mix(sum, y, z, p, e, k));
      z = words[p]!;
    }
    const y = words[0]!;
    words[last] = toU32(words[last]! + mix(sum, y, z, last, e, k));
    z = words[last]!;
  }
  return wordsToBuffer(words);
}

/** 解密：按尾词裁剪回原始字节。主要给单测与离线诊断用。 */
export function xxteaDecrypt(data: Buffer, key: Buffer): Buffer {
  const words = toWords(data, false);
  const total = words.length;
  if (total < 2) return Buffer.alloc(0);
  const last = total - 1;
  const k = keyWords(key);
  let sum = toU32((6 + Math.floor(52 / total)) * DELTA);
  let y = words[0]!;
  for (let round = 0; round < 6 + Math.floor(52 / total); round += 1) {
    const e = (sum >>> 2) & 3;
    for (let p = last; p > 0; p -= 1) {
      const z = words[p - 1]!;
      words[p] = toU32(words[p]! - mix(sum, y, z, p, e, k));
      y = words[p]!;
    }
    const z = words[last]!;
    words[0] = toU32(words[0]! - mix(sum, y, z, 0, e, k));
    y = words[0]!;
    sum = toU32(sum - DELTA);
  }
  const declared = words[last]!;
  const bytes = wordsToBuffer(words.slice(0, last));
  if (declared > bytes.length || bytes.length - declared > 3) return Buffer.alloc(0);
  return bytes.subarray(0, declared);
}

/** `nX.encrypt` = XXTEA(UTF-8) → Base64。 */
export function encryptToBase64(text: string, key: string): string {
  return xxteaEncrypt(Buffer.from(text, 'utf8'), Buffer.from(key, 'utf8')).toString('base64');
}

/** `nX.decrypt` = Base64 → XXTEA → UTF-8。 */
export function decryptFromBase64(encoded: string, key: string): string {
  return xxteaDecrypt(Buffer.from(encoded, 'base64'), Buffer.from(key, 'utf8')).toString('utf8');
}
