/**
 * TDID / 频道 turing 的网络调用（纯 HTTP，不依赖 Electron）。
 *
 * 两条链路：
 * 1. `POST https://browsertdidticket.m.qq.com/jprx/1941` —— TDID 风险服务，用
 *    EV（设备指纹 + 本次时间戳）换一份 `device_token`（`v2:...`）和 `signKey`。
 *    这是 SDK 里 `Eo()` 的 `netWork.request`，浏览器侧是普通 XHR、**不开
 *    `withCredentials`**。
 * 2. `POST https://pd.qq.com/qunng/guild/gotrpc/v1/get_sign` —— 用 `device_token`
 *    换 `sign_token`。服务端按 device_token 里的 signKey 算 `murmur2_32`
 *    当前缀，因此拿到之后必须原样保存。
 *
 * 两个接口都可能要求 pd.qq.com 的登录 Cookie；调用方可以按需传入 `cookie`。
 */

import { buildDeviceObject } from './device_profile';
import { buildTuringEnvelope, SDK_INFO } from './ev';
import { encryptToBase64 } from './xxtea';

/** SDK 里 `y7`：EV 外层加密密钥的种子（作用于设备 UUID）。 */
export const XXTEA_KEY_SEED = '01303975070694866490574863106155';
/** risk 接口（实测就是这个路径，SDK 里没有单独的 DFP 前置请求）。 */
export const RISK_URL = 'https://browsertdidticket.m.qq.com/jprx/1941';
export const SIGN_URL = 'https://pd.qq.com/qunng/guild/gotrpc/v1/get_sign';

/** 频道页 UA：与 `device_profile` 里的 `deviceObj[3]` 保持一致。 */
const CHANNEL_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface TuringRequestOptions {
  /** 账号配置里的持久设备 UUID（32 位小写 hex）。 */
  deviceUuid: string;
  /** 服务端下发的 risk token（`Es.rk`），首次为空。 */
  riskToken?: string;
  /** pd.qq.com 的 Cookie（`name=value; ...`），没有则不带。 */
  cookie?: string;
  /** 测试注入用；默认全局 `fetch`。 */
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface DeviceTokenResult {
  /** 形如 `v2:...`，10 分钟内有效。 */
  deviceToken: string;
  /** 与 deviceToken 配套的 32 位 hex 签名密钥。 */
  signKey: string;
  /** 服务端给的有效期（秒）。 */
  overtimeSeconds: number;
  /** 服务端可能刷新的 risk token，下次请求带回去。 */
  riskToken?: string;
}

const DEFAULT_TIMEOUT_MS = 15_000;

/** 浏览器侧真实会带上的头；风险服务按这些头 + 指纹打分。 */
function channelHeaders(cookie?: string): Record<string, string> {
  return {
    Accept: '*/*',
    'Content-type': 'application/json',
    Origin: 'https://pd.qq.com',
    Referer: 'https://pd.qq.com/',
    'User-Agent': CHANNEL_UA,
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-site',
    'sec-ch-ua': '"Chromium";v="158", "Not.A/Brand";v="24", "Google Chrome";v="158"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Linux"',
    ...(cookie ? { Cookie: cookie } : {}),
  };
}

async function postJson(
  url: string,
  body: unknown,
  options: {
    cookie?: string;
    fetchImpl?: FetchLike;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<unknown> {
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as FetchLike);
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new Error('turing 请求超时')),
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  const cancel = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', cancel, { once: true });
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: channelHeaders(options.cookie),
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`turing 接口返回 HTTP ${response.status}（${url}）`);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new TypeError(`turing 接口返回的不是 JSON（${url}）`);
    }
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', cancel);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * 构造 SDK 的 `nD()` 请求体。
 *
 * `content` 用 `XXTEA(uuid, y7)` 派生的外层密钥加密；`token` 没有历史 risk token
 * 时填一个按「当天」对齐的时间戳派生值（`cz`），有则原样回传。
 */
export function buildTuringRequestBody(
  payload: unknown,
  deviceUuid: string,
  options: { timestamp?: number; riskToken?: string } = {},
): Record<string, unknown> {
  const timestamp = options.timestamp ?? Date.now();
  const outerKey = encryptToBase64(deviceUuid, XXTEA_KEY_SEED);
  const staleRiskToken = options.riskToken;
  const hasRiskToken = Boolean(staleRiskToken && staleRiskToken.length > 0);
  // SDK: nz(outerKey, r7 - (r7 + 0x1b77400) % 0x5265c00) —— 以 UTC 当天 0 点为基准。
  const dayMs = 0x5265c00;
  const token = hasRiskToken
    ? staleRiskToken
    : encryptToBase64(outerKey, (timestamp - ((timestamp + 0x1b77400) % dayMs)).toString());
  return {
    req: {
      content: encryptToBase64(JSON.stringify(payload), outerKey),
      channel: SDK_INFO.channel,
      token,
      version: '1',
      type: hasRiskToken ? '1' : '0',
      timestamp: `${timestamp}`,
    },
  };
}

/** 构造 risk（`/jprx/1941`）请求体。 */
export function buildRiskRequestBody(
  deviceObj: Record<string, string>,
  options: { timestamp?: number; riskToken?: string; requestId?: string } = {},
): Record<string, unknown> {
  const timestamp = options.timestamp ?? Date.now();
  const envelope = buildTuringEnvelope(deviceObj, {
    timestamp,
    requestId: options.requestId,
    flags: 3,
  });
  return buildTuringRequestBody(envelope, deviceObj['1']!, {
    timestamp,
    ...(options.riskToken ? { riskToken: options.riskToken } : {}),
  });
}

/** 风险服务的返回里我们需要的字段。 */
export interface RiskResponse {
  ret: number;
  deviceToken: string;
  signKey: string;
  overtimeSeconds: number;
  riskToken?: string;
}

/** 解析 `/jprx/1941` 的响应；形状不对直接报错，不猜。 */
export function parseRiskResponse(payload: unknown): RiskResponse {
  const top = asRecord(payload);
  const data = asRecord(top?.data);
  const resp = asRecord(data?.resp);
  if (!resp) throw new TypeError('TDID 风险服务响应缺少 data.resp');
  const ret = typeof resp.ret === 'number' ? resp.ret : Number(resp.ret ?? -1);
  const deviceToken = typeof resp.msgBlock === 'string' ? resp.msgBlock : '';
  const signKey = typeof resp.signKey === 'string' ? resp.signKey : '';
  const overtime = typeof resp.overtime === 'number' ? resp.overtime : Number(resp.overtime ?? 0);
  if (!deviceToken) {
    throw new Error(`TDID 风险服务未下发 device_token（ret=${Number.isFinite(ret) ? ret : '?'}）`);
  }
  return {
    ret: Number.isFinite(ret) ? ret : -1,
    deviceToken,
    signKey,
    overtimeSeconds: Number.isFinite(overtime) ? overtime : 0,
    ...(typeof resp.token === 'string' && resp.token ? { riskToken: resp.token } : {}),
  };
}

/**
 * 用设备指纹换 `device_token`。
 *
 * 实测 `deviceObj[2]` 是空串（DFP 票据不是必填），所以这里不再先打 DFP 接口。
 *
 * 注意：`signKey` 只在服务端第一次见到这个设备 UUID 时下发；后续返回里可能为空
 * （SDK 会把旧的沿用下去）。调用方拿不到新 signKey 时应当保留旧值。
 */
export async function requestDeviceToken(
  options: TuringRequestOptions,
): Promise<DeviceTokenResult> {
  const deviceObj = buildDeviceObject(options.deviceUuid);
  const body = buildRiskRequestBody(deviceObj, {
    ...(options.riskToken ? { riskToken: options.riskToken } : {}),
  });
  const payload = await postJson(RISK_URL, body, options);
  const parsed = parseRiskResponse(payload);
  return {
    deviceToken: parsed.deviceToken,
    signKey: parsed.signKey,
    overtimeSeconds: parsed.overtimeSeconds,
    ...(parsed.riskToken ? { riskToken: parsed.riskToken } : {}),
  };
}

/** 解析 `v1/get_sign` 的响应。 */
export function parseSignResponse(payload: unknown): string {
  const top = asRecord(payload);
  const data = asRecord(top?.data);
  const token = data?.sign_token;
  if (typeof token !== 'string' || !isValidSignToken(token)) {
    const retcode = top?.retcode;
    throw new Error(
      `获取频道签名 token 失败${retcode === undefined ? '' : `（retcode=${String(retcode)}）`}`,
    );
  }
  return token;
}

/** `sign_token` 形如 `<有符号32位数>:<base64>`。 */
export function isValidSignToken(token: string): boolean {
  return /^-?\d+:[A-Za-z0-9+/=]+$/.test(token);
}

/** 用 `device_token` 换 `sign_token`。 */
export async function exchangeSignToken(
  deviceToken: string,
  options: Pick<TuringRequestOptions, 'cookie' | 'fetchImpl' | 'signal' | 'timeoutMs'> = {},
): Promise<string> {
  const payload = await postJson(SIGN_URL, { device_token: deviceToken }, options);
  return parseSignResponse(payload);
}
