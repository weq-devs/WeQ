import { IS_WEB } from './target.shared';
import { RemoteWorkspacePendingError } from './remoteWorkspaceCheck';
import { useWebConnection } from '../state/webConnection';

const TRANSPORT_MESSAGE =
  /^(?:Load failed|Failed to fetch|NetworkError when attempting to fetch resource\.?|The Internet connection appears to be offline\.?|The network connection was lost\.?|请求超时，请稍后重试。|正在连接电脑，本机缓存可继续浏览)$/i;

function httpStatusOf(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const meta = (error as { meta?: { response?: unknown } }).meta;
  const response = meta?.response;
  if (response && typeof response === 'object' && 'status' in response) {
    const status = (response as { status?: unknown }).status;
    return typeof status === 'number' ? status : undefined;
  }
  return undefined;
}

function hasServerCode(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const data = (error as { data?: { code?: unknown } }).data;
  return typeof data?.code === 'string' && data.code.length > 0;
}

function messageOf(error: unknown): string {
  if (typeof error === 'string') return error.trim();
  if (error instanceof Error) return error.message.trim();
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message.trim();
  }
  return '';
}

function connectionOffline(): boolean {
  if (typeof window !== 'undefined') {
    const nativeState = window.weqRemoteConnection?.state;
    if (nativeState === 'network' || nativeState === 'connection') return true;
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  return useWebConnection.getState().status !== 'connected';
}

/** 识别浏览器／Remote 与电脑宿主之间的传输层中断，区分于宿主返回的业务错误。 */
export function isWebTransportError(error: unknown, isWeb = IS_WEB): boolean {
  if (!isWeb || !error) return false;
  if (error instanceof RemoteWorkspacePendingError) return true;
  const status = httpStatusOf(error);
  if (status === 502 || status === 503 || status === 504) return true;
  if (hasServerCode(error)) return false;
  const message = messageOf(error);
  if (message && TRANSPORT_MESSAGE.test(message)) return true;
  return status === undefined && connectionOffline();
}

export function webConnectionInterruptedNotice(): string {
  if (typeof window !== 'undefined' && window.weqRemoteConnection?.state === 'network')
    return '手机网络已断开，任务状态暂未刷新，网络恢复后会自动更新。';
  return '与电脑的连接暂时中断，任务状态暂未刷新，连接恢复后会自动更新。';
}
