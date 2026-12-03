/**
 * 频道（pd.qq.com）会话定位。
 *
 * 内置频道浏览器、turing 签名凭据读取等能力共用同一套分区规则：按账号
 * `(uin, dataDir)` 隔离的持久化 Cookie 分区，以及频道页地址。抽在这里避免
 * `channel.ts` 与主进程路由互相 import 形成环。
 */

import { accountConfigId } from '@weq/service';
import { getAppContext } from './context/app_context';

/** 频道网页地址（内置浏览器、webview 与签名凭据读取共用）。 */
export const CHANNEL_URL = 'https://pd.qq.com/';
/** 频道 p_skey 的固定域（`ptFetchCredentials` 的 domain 参数）。 */
export const CHANNEL_PSKEY_DOMAIN = 'pd.qq.com';

/**
 * 当前账号的持久化分区。Cookie 落在磁盘上的 `persist:` 分区里；键包含
 * `accountConfigId(uin, dataDir)`，同一 UIN 的不同数据目录也不会串号。
 */
export function resolveChannelPartition(): string {
  const ctx = getAppContext();
  const uin = ctx.account?.context.uin;
  if (!uin) return 'persist:qqchannel-anon';
  const dataDir = ctx.services?.accountConfig.getRecord()?.dataDir;
  return `persist:qqchannel-${accountConfigId(String(uin), dataDir)}`;
}
