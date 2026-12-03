/**
 * TDID 用到的小工具：murmur2_32（`fv`）与线性同余（`np`）。
 *
 * 两者都直接从 `TDID-SAAS-buildSign-2.5.6` 的混淆代码里还原：
 * - `fv(str, seed[, unsigned])`：murmur2_32，未给 seed 时等价 seed = 0；
 *   第三个参数为真才 `>>> 0`，SDK 内部比对 signToken 时用的是**有符号**结果。
 * - `np(x)`：`0x7fff & (0x343fd * (x >> 16) + ((0x343fd * (x & 0xffff) + 0x269ec3) >> 16))`，
 *   用于给 `statisticsInfo[10]` 补几轮伪随机。
 */

/** murmur2_32，结果保持在 32 位无符号。 */
export function murmur2(input: Buffer | string, seed = 0): number {
  const data = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  const m = 0x5bd1e995;
  let hash = (seed ^ data.length) >>> 0;
  let offset = 0;
  let remaining = data.length;
  // Math.imul 保持 32 位乘法语义，和 JS 里 `*` 后再 >>> 0 一致。
  const mul = (a: number, b: number) => Math.imul(a, b) >>> 0;

  while (remaining >= 4) {
    let k =
      data[offset]! |
      (data[offset + 1]! << 8) |
      (data[offset + 2]! << 16) |
      (data[offset + 3]! << 24);
    k = mul(k, m);
    k = (k ^ (k >>> 24)) >>> 0;
    k = mul(k, m);
    hash = mul(hash, m);
    hash = (hash ^ k) >>> 0;
    offset += 4;
    remaining -= 4;
  }

  if (remaining === 3) hash = (hash ^ (data[offset + 2]! << 16)) >>> 0;
  if (remaining >= 2) hash = (hash ^ (data[offset + 1]! << 8)) >>> 0;
  if (remaining >= 1) {
    hash = (hash ^ data[offset]!) >>> 0;
    hash = mul(hash, m);
  }

  hash = (hash ^ (hash >>> 13)) >>> 0;
  hash = mul(hash, m);
  hash = (hash ^ (hash >>> 15)) >>> 0;
  return hash;
}

/** murmur2 的**有符号**十进制形态 —— 就是 signToken 前缀里的那个数。 */
export function murmur2Signed(input: Buffer | string, seed = 0): number {
  return murmur2(input, seed) | 0;
}

/** `np(x)`：SDK 的随机补数。 */
export function lcgStep(value: number): number {
  const x = value >>> 0;
  const hi = 0x343fd * (x >>> 16);
  const lo = 0x343fd * (x & 0xffff) + 0x269ec3;
  return (hi + Math.floor(lo / 0x10000)) & 0x7fff;
}
