import {
  createWSClient,
  type TRPCWebSocketClient,
  type WebSocketClientOptions,
} from '@trpc/client';

/** v10 的 close() 会结束订阅。只在探测失败时迁移订阅，并忽略退役客户端的回调。 */
export function createRemoteSubscriptionClient(opts: WebSocketClientOptions) {
  const subscriptions = new Set<() => void>();
  let closed = false;
  let client = open();
  let probe: Promise<boolean> | undefined;

  function open() {
    const instance = createWSClient({
      ...opts,
      onOpen: () => {
        if (client === instance && !closed) opts.onOpen?.();
      },
      onClose: (cause) => {
        if (client === instance && !closed) opts.onClose?.(cause);
      },
    });
    return instance;
  }

  const request: TRPCWebSocketClient['request'] = (op, callbacks) => {
    let release: (() => void) | undefined;
    const subscribe = () => {
      const current = client;
      release?.();
      release = current.request(op, {
        next: (value) => {
          if (current === client) callbacks.next(value);
        },
        error: (error) => {
          if (current === client) callbacks.error(error);
        },
        complete: () => {
          if (current === client) callbacks.complete();
        },
      });
    };
    subscriptions.add(subscribe);
    subscribe();
    return () => {
      subscriptions.delete(subscribe);
      release?.();
    };
  };

  return {
    request,
    getConnection: () => client.getConnection(),
    close() {
      closed = true;
      client.close();
    },
    check(canReplace: () => boolean) {
      if (probe) return probe;
      const current = client;
      const socket = current.getConnection();
      probe = new Promise<boolean>((resolve) => {
        let done = false;
        const timer = setTimeout(() => finish(false), 5000);
        const cancel = current.request(
          // 正常 tRPC 请求从 1 开始编号。探测只发在当前订阅连接，不走 HTTP。
          { id: -1, path: 'startup.connectionProbe', type: 'query', input: undefined, context: {} },
          { next: () => finish(true), error: () => finish(false), complete: () => finish(false) },
        );
        function finish(replied: boolean) {
          if (done) return;
          done = true;
          clearTimeout(timer);
          // v10 处理响应时仍使用当前请求记录，等该回调返回后再释放。
          queueMicrotask(() => {
            cancel();
            resolve(replied);
          });
        }
      })
        .then((replied) => {
          if (
            !replied &&
            !closed &&
            current === client &&
            socket === client.getConnection() &&
            canReplace()
          ) {
            opts.onClose?.();
            client = open();
            for (const subscribe of subscriptions) subscribe();
            current.close();
          }
          return replied;
        })
        .finally(() => {
          probe = undefined;
        });
      return probe;
    },
  };
}
