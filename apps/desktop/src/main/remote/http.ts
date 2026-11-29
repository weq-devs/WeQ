import { createServer, type IncomingMessage } from 'node:http';
import { type RemotePairing, claimSchema, tokenHash } from './pairing';
import type { RemoteWebGateway } from './web_gateway';
import { observeRemoteRequest } from './device';
import { normalizeHex } from '../../shared/theme_colors';

export interface RemoteConnectionRoutes {
  endpoints: string[];
  fingerprint: string;
}

function bearer(req: IncomingMessage): string {
  const value = req.headers.authorization ?? '';
  return /^Bearer [a-f0-9]{64}$/.test(value) ? value.slice(7) : '';
}

export function createRemoteServer(
  pairing: RemotePairing,
  web?: Pick<RemoteWebGateway, 'handle' | 'attach' | 'close'> &
    Partial<Pick<RemoteWebGateway, 'stableWebRelease' | 'webAccountEntry'>>,
  readThemeAccent?: () => string | undefined,
  readConnectionRoutes?: () => RemoteConnectionRoutes | undefined,
) {
  let windowStart = Date.now();
  // 未授权请求与已授权设备分别计数，避免单个来源耗尽所有设备的限额。
  const requests = new Map<string, number>();
  const server = createServer(async (req, res) => {
    const send = (code: number, value: unknown) => {
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(JSON.stringify(value));
    };
    if (!(req.url ?? '').startsWith('/v1/') && web) {
      web.handle(req, res);
      return;
    }
    // 原生客户端协议，不接受网页跨源调用，也不返回 CORS 授权。
    if (req.headers.origin) return send(403, { error: '不接受浏览器来源。' });
    if (Date.now() - windowStart >= 60_000) {
      windowStart = Date.now();
      requests.clear();
    }
    const token = bearer(req);
    const observation = observeRemoteRequest(req);
    const authorized = !!token && pairing.authenticate(token, observation);
    const quota = authorized
      ? `device:${tokenHash(token)}`
      : `peer:${req.socket.remoteAddress ?? 'unknown'}`;
    const count = (requests.get(quota) ?? 0) + 1;
    requests.set(quota, count);
    if (count > 120) return send(429, { error: '请求过于频繁。' });
    const path = req.url ?? '';
    try {
      if (req.method === 'GET' && path === '/v1/hello') {
        return send(200, { product: 'WeQ Remote', protocol: 1 });
      }
      if (req.method === 'POST' && path === '/v1/pair') {
        if (Number(req.headers['content-length']) > 4096) {
          req.resume();
          return send(413, { error: '请求过大。' });
        }
        if (!req.headers['content-type']?.startsWith('application/json')) {
          return send(415, { error: '需要 JSON。' });
        }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          const bytes = Buffer.from(chunk);
          size += bytes.length;
          if (size > 4096) {
            send(413, { error: '请求过大。' });
            req.resume();
            return;
          }
          chunks.push(bytes);
        }
        const input = claimSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        return send(201, pairing.claim(input, observation));
      }
      if (!token) return send(401, { error: '需要设备凭据。' });
      const match = /^\/v1\/pair\/([a-f0-9-]{36})$/.exec(path);
      if (req.method === 'GET' && match) {
        const result = pairing.poll(match[1]!, token);
        return result ? send(200, result) : send(401, { error: '请求已失效。' });
      }
      if (!authorized) return send(401, { error: '设备未授权。' });
      if (req.method === 'GET' && path === '/v1/status') {
        const webRelease = await web?.stableWebRelease?.();
        // 空字符串表示桌面使用默认主题色；字段缺失则表示宿主不提供同步。
        let themeAccent: string | undefined;
        try {
          const value = readThemeAccent?.();
          themeAccent = value === '' ? '' : (normalizeHex(value) ?? undefined);
        } catch {
          /* 主题设置不可读不影响连接校验。 */
        }
        return send(200, {
          product: 'WeQ Remote',
          protocol: 1,
          scope: 'status:read',
          online: true,
          webRelease,
          webAccountEntry: web?.webAccountEntry,
          themeAccent,
          connectionRoutes: readConnectionRoutes?.(),
        });
      }
      return send(404, { error: '接口不存在。' });
    } catch {
      return send(400, { error: '请求无效或邀请已失效。' });
    }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 10_000;
  // 业务响应与订阅可能长时间没有字节；收包时限不应变成业务执行时限。
  server.timeout = 0;
  server.maxConnections = 16;
  web?.attach(server);
  server.once('close', () => web?.close());
  return server;
}
