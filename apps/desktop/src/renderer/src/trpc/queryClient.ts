import { QueryClient } from '@tanstack/react-query';
import { configureProfileQueries } from '../lib/profileQuery';
import { isRemoteClient } from '../lib/remoteClient';

export function createQueryClient(isWeb: boolean): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      // 桌面请求走本机 IPC；系统断网不能暂停本地读取、保存和重试。
      queries: {
        networkMode: isWeb && !isRemoteClient() ? 'online' : 'always',
        staleTime: 5 * 60_000,
        cacheTime: 30 * 60_000,
        // 页面卸载时，变更只会标记缓存失效。重新打开页面时补读这类查询。
        refetchOnMount: (query) => query.state.isInvalidated,
        // Native 探测可能短暂阻塞主进程，窗口重新聚焦时不重复执行。
        refetchOnReconnect: false,
        refetchOnWindowFocus: false,
      },
      mutations: { networkMode: isWeb ? 'online' : 'always' },
    },
  });
  configureProfileQueries(client);
  return client;
}
