/**
 * 组装 TDID risk 请求的 EV 载荷（SDK 里的 `EV` 对象）。
 *
 * 字段与顺序对齐 `Mt()` / `Ew()` / `Ef()`：
 *
 * ```text
 * timestamp, sdkInfo, deviceObj, productInfo, clientInfo,
 * statisticsInfo, extraIds, reduceFeatureObj, flags
 * ```
 *
 * `statisticsInfo[10]` 是 `nn(timestamp, deviceObj)`：
 * `'01' + murmur2(utf8(所有 deviceObj 值依次拼接 + LCG 补数), seed=0x100)`。
 * 注意 SDK 先把字符串交给 `TextEncoder` 再喂 murmur —— 中文会变成 UTF-8 字节，
 * 直接对 JS 字符串算哈希会得到不同结果（样本验证过）。
 */

import { lcgStep, murmur2 } from './hash';

/** `Mt()` 里 sdkInfo 的固定值（来自 buildSign-2.5.6 的 `fQ`）。 */
export const SDK_INFO = {
  buildno: 200506,
  sdkver: '2.5.6',
  lc: 'A862EB2B91486833',
  channel: '109005',
  platform: 4,
} as const;

/** `Ew()` 用到的 args.clientInfo 默认值。 */
const CLIENT_INFO = {
  requestSeq: '',
  metaData: '',
  channel: '',
  buildNo: 0,
  version: '',
  lc: '',
  extraInfo: 'mp-guild',
  wx_appid: 'bdfdcb60806149a547',
} as const;

export interface TuringEnvelope {
  timestamp: number;
  sdkInfo: typeof SDK_INFO;
  deviceObj: Record<string, string>;
  productInfo: { clientVer: string; requestPackageName: string };
  clientInfo: typeof CLIENT_INFO;
  statisticsInfo: Record<string, string>;
  extraIds: Record<string, string>;
  reduceFeatureObj: Record<string, string>;
  flags: number;
}

/**
 * `nn(ts, deviceObj)` —— 按 JS `Object.keys` 顺序取所有值（数值键自动升序），
 * 再追加以 `timestamp` 为种子的 LCG 补数，最后做 murmur2（seed 0x100）。
 */
export function deviceStatistics(timestamp: number, deviceObj: Record<string, string>): string {
  const values: string[] = [];
  const keys = Object.keys(deviceObj);
  for (const key of keys) values.push(deviceObj[key]!);
  let state = timestamp;
  const rounds = Math.floor(keys.length / 4) + 1;
  for (let i = 0; i < rounds; i += 1) {
    state = lcgStep(state);
    values.push(state.toString(16));
  }
  return `01${murmur2(values.join(''), 0x100).toString(16)}`;
}

/**
 * 构造一次 risk 请求的 EV。`flags` 与 SDK 的 `cache` 参数同义（1 = 走缓存分支），
 * 从频道页抓到的样本里就是 1。
 */
export function buildTuringEnvelope(
  deviceObj: Record<string, string>,
  options: { timestamp?: number; requestId?: string; flags?: number } = {},
): TuringEnvelope {
  const timestamp = options.timestamp ?? Date.now();
  return {
    timestamp,
    sdkInfo: SDK_INFO,
    deviceObj,
    productInfo: { clientVer: '', requestPackageName: '' },
    clientInfo: CLIENT_INFO,
    statisticsInfo: {
      '10': deviceStatistics(timestamp, deviceObj),
      '11': options.requestId ?? crypto.randomUUID(),
    },
    extraIds: { '1': '' },
    reduceFeatureObj: {},
    flags: options.flags ?? 3,
  };
}
