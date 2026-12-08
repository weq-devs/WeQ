import { createServer, connect, type Server, type Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import {
  buildServerFrame,
  buildServerPlain,
  parseServerFrame,
  parseServerPlain,
  decodedBody,
  inspectRecallPush,
} from '@weqbot/protocol/qq-sync';
import { filterDatalineEchoPush, type DatalineTextEcho } from './dataline_echo';
import type { RecallJournal } from './recall_journal';

export interface SyncCredential {
  uin: string;
  key: string;
  generation: string;
  selfUid?: string;
}
export interface RecallPolicy {
  owner: string;
  enabled: boolean;
  block: boolean;
  all: boolean;
  targets: { kind: 'c2c' | 'group' | 'dataline'; id: string }[];
}
type Template = {
  outer: ReturnType<typeof parseServerFrame>;
  inner: ReturnType<typeof parseServerPlain>;
  generation: string;
};
interface Tunnel {
  id: number;
  client: Socket;
  upstream?: Socket;
  connectRequestedAt?: number;
  framer: FrameBuffer;
  template?: Template;
  pendingAccount?: { uin: string; generation: string; at: number };
  waiting: Set<() => void>;
  filtering?: boolean;
  fragmentTimer?: ReturnType<typeof setTimeout>;
}

const CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_DATALINE_SUPPRESSION_TTL_MS = 30_000;
const MAX_DATALINE_SUPPRESSION_TTL_MS = 120_000;
const MAX_DATALINE_SUPPRESSIONS_PER_ACCOUNT = 256;

interface DatalineSuppressionEntry {
  id: string;
  generation: string;
  dstTerType: 1 | 2 | 3;
  textHash: string;
  expiresAt: number;
}

/** 登录前导字节透传，已识别的完整 MSF 帧供解密和边界判断。 */
export class FrameBuffer {
  private buffer: Buffer = Buffer.alloc(0);
  private aligned = false;
  get atBoundary() {
    return this.aligned && this.buffer.length === 0;
  }
  get pending(): Buffer {
    return this.buffer;
  }
  flush(): Buffer {
    const pending = this.buffer;
    this.buffer = Buffer.alloc(0);
    this.aligned = false;
    return pending;
  }
  feed(chunk: Buffer): Buffer[] {
    return this.parts(chunk)
      .filter((part) => part.frame)
      .map((part) => part.data);
  }
  parts(chunk: Buffer): { frame: boolean; data: Buffer }[] {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const frames: { frame: boolean; data: Buffer }[] = [];
    while (this.buffer.length >= 9) {
      const length = this.buffer.readUInt32BE();
      const protocol = this.buffer.readUInt32BE(4);
      if (
        length < 14 ||
        length > 16 * 1024 * 1024 ||
        ![12, 13].includes(protocol) ||
        this.buffer[8]! > 2
      ) {
        this.aligned = false;
        const positions = [Buffer.from([0, 0, 0, 12]), Buffer.from([0, 0, 0, 13])]
          .map((signature) => this.buffer.indexOf(signature, 5))
          .filter((position) => position >= 5);
        const end = positions.length ? Math.min(...positions) - 4 : this.buffer.length;
        frames.push({ frame: false, data: this.buffer.subarray(0, end) });
        this.buffer = this.buffer.subarray(end);
        continue;
      }
      if (this.buffer.length < length) break;
      frames.push({ frame: true, data: this.buffer.subarray(0, length) });
      this.buffer = this.buffer.subarray(length);
      this.aligned = true;
    }
    return frames;
  }
}

export class QqSyncProxy {
  private server?: Server;
  private readonly tunnels = new Map<number, Tunnel>();
  private readonly credentials = new Map<string, SyncCredential>();
  private readonly live = new Map<string, { generation: string; socket: Socket }>();
  private readonly delivered = new Set<string>();
  private nextId = 0;
  private deliveredCount = 0;
  private readonly policies = new Map<
    string,
    { value: RecallPolicy; expires: number; generation: string }
  >();
  private readonly datalineSuppressions = new Map<string, DatalineSuppressionEntry[]>();
  private lastRecallError = '';
  private filteredRecalls = 0;
  private filteredDatalineEchoes = 0;
  private queuedLiveFrames = 0;
  constructor(private readonly journal?: RecallJournal) {}

  setRecallPolicy(uin: string, generation: string, value: RecallPolicy) {
    if (this.credentials.get(uin)?.generation !== generation) throw new Error('QQ 会话已变化');
    this.policies.set(uin, { value, expires: Date.now() + 10000, generation });
  }
  takeRecallEvents(uin: string, generation: string, ack: string[]) {
    const policy = this.policies.get(uin);
    if (!policy || policy.generation !== generation) throw new Error('QQ 会话已变化');
    return this.journal?.take(policy.value.owner, ack) ?? [];
  }
  private recallPolicy(uin: string) {
    const policy = this.policies.get(uin);
    return policy &&
      policy.expires > Date.now() &&
      policy.value.enabled &&
      policy.generation === this.credentials.get(uin)?.generation
      ? policy.value
      : undefined;
  }

  suppressDatalineEcho(
    uin: string,
    generation: string,
    entry: { id: string; dstTerType: 1 | 2 | 3; textHash: string; ttlMs?: number },
  ) {
    if (this.credentials.get(uin)?.generation !== generation) throw new Error('QQ 会话已变化');
    const now = Date.now();
    const ttl = Math.max(
      1000,
      Math.min(MAX_DATALINE_SUPPRESSION_TTL_MS, entry.ttlMs ?? DEFAULT_DATALINE_SUPPRESSION_TTL_MS),
    );
    const active = this.activeDatalineSuppressions(uin, now).filter((item) => item.id !== entry.id);
    active.push({
      id: entry.id,
      generation,
      dstTerType: entry.dstTerType,
      textHash: entry.textHash,
      expiresAt: now + ttl,
    });
    if (active.length > MAX_DATALINE_SUPPRESSIONS_PER_ACCOUNT) {
      active.splice(0, active.length - MAX_DATALINE_SUPPRESSIONS_PER_ACCOUNT);
    }
    this.datalineSuppressions.set(uin, active);
  }

  cancelDatalineEcho(uin: string, generation: string, id: string) {
    const list = this.datalineSuppressions.get(uin);
    if (!list?.length) return;
    const next = list.filter((item) => !(item.id === id && item.generation === generation));
    if (next.length) this.datalineSuppressions.set(uin, next);
    else this.datalineSuppressions.delete(uin);
  }

  private activeDatalineSuppressions(uin: string, now = Date.now()): DatalineSuppressionEntry[] {
    const list = this.datalineSuppressions.get(uin);
    if (!list?.length) return [];
    const generation = this.credentials.get(uin)?.generation;
    if (!generation) {
      this.datalineSuppressions.delete(uin);
      return [];
    }
    const active = list.filter((item) => item.generation === generation && item.expiresAt > now);
    if (active.length !== list.length) {
      if (active.length) this.datalineSuppressions.set(uin, active);
      else this.datalineSuppressions.delete(uin);
    }
    return active;
  }

  private consumeDatalineSuppression(
    uin: string,
    generation: string,
    echo: DatalineTextEcho,
  ): boolean {
    const active = this.activeDatalineSuppressions(uin);
    const index = active.findIndex(
      (item) =>
        item.generation === generation &&
        item.dstTerType === echo.dstTerType &&
        item.textHash === echo.textHash,
    );
    if (index < 0) return false;
    active.splice(index, 1);
    if (active.length) this.datalineSuppressions.set(uin, active);
    else this.datalineSuppressions.delete(uin);
    return true;
  }

  subscribeLive(uin: string, generation: string, socket: Socket) {
    if (this.credentials.get(uin)?.generation !== generation) throw new Error('QQ 会话已变化');
    this.live.get(uin)?.socket.destroy();
    const subscription = { generation, socket };
    this.live.set(uin, subscription);
    socket.once('close', () => {
      if (this.live.get(uin) === subscription) this.live.delete(uin);
    });
  }

  setCredential(value: SyncCredential) {
    if (!/^\d{4,16}$/.test(value.uin) || !/^[a-f\d]{32}$/i.test(value.key))
      throw new Error('账号会话无效');
    const subscription = this.live.get(value.uin);
    if (subscription && subscription.generation !== value.generation) subscription.socket.destroy();
    this.credentials.set(value.uin, value);
  }
  forget(uin: string) {
    this.live.get(uin)?.socket.destroy();
    this.credentials.delete(uin);
    this.policies.delete(uin);
    this.datalineSuppressions.delete(uin);
    for (const tunnel of this.tunnels.values()) {
      if (tunnel.template?.outer.uin === uin) tunnel.template = undefined;
      if (tunnel.pendingAccount?.uin === uin) tunnel.pendingAccount = undefined;
    }
  }
  status() {
    const tunnels = [...this.tunnels.values()];
    const recent = Date.now() - CONNECT_TIMEOUT_MS;
    const accounts = new Set<string>();
    const connectingAccounts = new Set<string>();
    for (const { template, pendingAccount } of tunnels) {
      if (template && template.generation === this.credentials.get(template.outer.uin)?.generation)
        accounts.add(template.outer.uin);
      if (
        pendingAccount &&
        pendingAccount.at > recent &&
        pendingAccount.generation === this.credentials.get(pendingAccount.uin)?.generation
      )
        connectingAccounts.add(pendingAccount.uin);
    }
    for (const uin of accounts) connectingAccounts.delete(uin);
    return {
      running: Boolean(this.server?.listening),
      tunnels: tunnels.length,
      connecting: tunnels.some(
        ({ connectRequestedAt, template }) =>
          !template && connectRequestedAt !== undefined && connectRequestedAt > recent,
      ),
      accounts: [...accounts],
      connectingAccounts: [...connectingAccounts],
      delivered: this.deliveredCount,
      recallError: this.lastRecallError,
      filteredRecalls: this.filteredRecalls,
      filteredDatalineEchoes: this.filteredDatalineEchoes,
      queuedLiveFrames: this.queuedLiveFrames,
    };
  }
  async start(port: number, persist?: (boundPort: number) => Promise<void>) {
    const server = createServer({ allowHalfOpen: true }, (client) => {
      if (this.server === server) this.accept(client);
      else client.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    const address = server.address() as { port: number };
    try {
      await persist?.(address.port);
    } catch (error) {
      server.close();
      throw error;
    }
    const previous = this.server;
    this.server = server;
    // 已建立的 QQ 隧道继续转发，旧地址停止接收新连接。
    previous?.close();
    return address.port;
  }
  async close() {
    for (const subscription of this.live.values()) subscription.socket.destroy();
    this.live.clear();
    this.credentials.clear();
    this.policies.clear();
    this.datalineSuppressions.clear();
    for (const tunnel of this.tunnels.values()) {
      clearTimeout(tunnel.fragmentTimer);
      tunnel.client.destroy();
      tunnel.upstream?.destroy();
      for (const wake of tunnel.waiting) wake();
    }
    const server = this.server;
    this.server = undefined;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private accept(client: Socket) {
    const tunnel: Tunnel = {
      id: ++this.nextId,
      client,
      framer: new FrameBuffer(),
      waiting: new Set(),
    };
    this.tunnels.set(tunnel.id, tunnel);
    let buffer: Buffer = Buffer.alloc(0);
    let phase: 'hello' | 'socks' | 'connecting' | 'stream' = 'hello';
    const timeout = setTimeout(() => client.destroy(), CONNECT_TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(timeout);
      clearTimeout(tunnel.fragmentTimer);
      this.tunnels.delete(tunnel.id);
      tunnel.upstream?.destroy();
      for (const wake of tunnel.waiting) wake();
    };
    client.on('close', cleanup);
    client.on('error', () => client.destroy());
    const establish = (
      host: string,
      port: number,
      protocol: 'http' | 'socks',
      consumed: number,
    ) => {
      phase = 'connecting';
      client.pause();
      client.removeListener('data', handshake);
      const tail = buffer.subarray(consumed);
      buffer = Buffer.alloc(0);
      if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
        client.destroy();
        return;
      }
      tunnel.connectRequestedAt = Date.now();
      const upstream = connect({ host, port, allowHalfOpen: true });
      tunnel.upstream = upstream;
      upstream.setNoDelay(true);
      client.setNoDelay(true);
      upstream.on('error', () => client.destroy());
      upstream.on('close', () => {
        client.destroy();
        for (const wake of tunnel.waiting) wake();
      });
      upstream.once('connect', () => {
        clearTimeout(timeout);
        phase = 'stream';
        client.write(
          protocol === 'http'
            ? 'HTTP/1.1 200 Connection Established\r\n\r\n'
            : Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]),
        );
        if (tail.length) upstream.write(tail);
        client.pipe(upstream);
        client.resume();
      });
      upstream.on('data', (data: Buffer) => {
        clearTimeout(tunnel.fragmentTimer);
        if (tunnel.framer.atBoundary) {
          const activeUin = tunnel.template?.outer.uin ?? tunnel.pendingAccount?.uin;
          tunnel.filtering = Boolean(
            activeUin &&
              (this.recallPolicy(activeUin)?.block ||
                this.activeDatalineSuppressions(activeUin).length > 0),
          );
        }
        if (tunnel.filtering) {
          for (const part of tunnel.framer.parts(data)) {
            const output = part.frame ? this.observe(tunnel, part.data, true) : part.data;
            if (output && !client.write(output)) upstream.pause();
          }
        } else {
          if (!client.write(data)) upstream.pause();
          for (const frame of tunnel.framer.feed(data)) this.observe(tunnel, frame);
        }
        if (tunnel.filtering && !tunnel.framer.atBoundary && tunnel.framer.pending.length) {
          tunnel.fragmentTimer = setTimeout(() => {
            // 无完整帧时保留观察缓冲并先透传已收字节，避免异常/慢分片堵住 QQ 连接。
            tunnel.filtering = false;
            if (!client.write(tunnel.framer.pending)) upstream.pause();
            this.lastRecallError = '推送分片等待超时，本帧已正常转发';
          }, 2000);
        }
        if (tunnel.framer.atBoundary) for (const wake of tunnel.waiting) wake();
      });
      client.on('drain', () => upstream.resume());
      upstream.on('end', () =>
        client.end(tunnel.filtering ? tunnel.framer.flush() : Buffer.alloc(0)),
      );
    };
    const handshake = (data: Buffer) => {
      buffer = Buffer.concat([buffer, data]);
      if (buffer.length > 65536) {
        client.destroy();
        return;
      }
      if (phase === 'hello' && buffer[0] === 5) {
        if (buffer.length < 2 || buffer.length < 2 + buffer[1]!) return;
        const count = buffer[1]!;
        if (!buffer.subarray(2, 2 + count).includes(0)) {
          client.end(Buffer.from([5, 255]));
          return;
        }
        client.write(Buffer.from([5, 0]));
        buffer = buffer.subarray(2 + count);
        phase = 'socks';
      }
      if (phase === 'socks') {
        if (buffer.length < 4) return;
        if (buffer[0] !== 5 || buffer[1] !== 1 || buffer[2] !== 0) {
          client.destroy();
          return;
        }
        const type = buffer[3];
        const size =
          type === 1 ? 4 : type === 4 ? 16 : type === 3 && buffer.length >= 5 ? buffer[4]! : 0;
        if (!size || ![1, 3, 4].includes(type!)) {
          if (buffer.length >= 5) client.destroy();
          return;
        }
        const offset = type === 3 ? 5 : 4;
        if (buffer.length < offset + size + 2) return;
        const address = buffer.subarray(offset, offset + size);
        const host =
          type === 1
            ? [...address].join('.')
            : type === 3
              ? address.toString()
              : Array.from({ length: 8 }, (_, index) =>
                  address.readUInt16BE(index * 2).toString(16),
                ).join(':');
        establish(host, buffer.readUInt16BE(offset + size), 'socks', offset + size + 2);
      } else if (phase === 'hello') {
        const end = buffer.indexOf('\r\n\r\n');
        if (end < 0) return;
        const match = /^CONNECT (\[[^\]]+\]|[^\s:]+):(\d+) HTTP\/1\.[01]\r\n/.exec(
          buffer.toString(),
        );
        if (!match) {
          client.end('HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n');
          return;
        }
        establish(match[1]!.replace(/^\[|\]$/g, ''), Number(match[2]), 'http', end + 4);
      }
    };
    client.on('data', handshake);
  }

  private observe(tunnel: Tunnel, frame: Buffer, filtering = false): Buffer {
    try {
      const size = frame.readUInt32BE(10);
      if (size < 4 || size > 20 || 10 + size > frame.length) return frame;
      const uin = frame.subarray(14, 10 + size).toString();
      const credential = this.credentials.get(uin);
      if (!credential) return frame;
      const key = Buffer.from(credential.key, 'hex');
      const outer = parseServerFrame(frame, key);
      const inner = parseServerPlain(outer.plain);
      if (inner.command !== 'trpc.msg.olpush.OlPushService.MsgPush') {
        if (
          outer.encryption === 1 &&
          (tunnel.template?.outer.uin !== uin ||
            tunnel.template.generation !== credential.generation)
        ) {
          tunnel.template = undefined;
          tunnel.pendingAccount = { uin, generation: credential.generation, at: Date.now() };
        }
        return frame;
      }
      tunnel.template = { outer, inner, generation: credential.generation };
      tunnel.pendingAccount = undefined;
      const policy = this.recallPolicy(uin);
      const live = this.live.get(uin);
      const suppressions = this.activeDatalineSuppressions(uin);
      if (!live && (!policy || !credential.selfUid || !this.journal) && !suppressions.length)
        return frame;
      const body = decodedBody(inner);
      if (live?.generation === credential.generation && body.byteLength <= 256 * 1024) {
        // WeQ 消费落后时退出订阅，由宿主重新连接并通过数据库补齐。
        if (live.socket.writableLength > 512 * 1024) live.socket.destroy();
        else {
          live.socket.write(`${JSON.stringify({ body: Buffer.from(body).toString('base64') })}\n`);
          this.queuedLiveFrames++;
        }
      }
      let nextBody: Buffer = body;
      let removed = 0;
      if (policy && credential.selfUid && this.journal) {
        const protects = (target: { kind: 'c2c' | 'group'; conv: string }) =>
          policy.all ||
          policy.targets.some((item) => item.kind === target.kind && item.id === target.conv);
        const inspected = inspectRecallPush(
          nextBody,
          credential.selfUid,
          protects,
          filtering && policy.block,
        );
        this.journal.append(policy.owner, inspected.observed);
        this.lastRecallError = '';
        if (inspected.removed) {
          nextBody = inspected.body;
          removed += inspected.removed;
          this.filteredRecalls += inspected.removed;
        }
      }
      if (filtering && suppressions.length) {
        const suppressed = filterDatalineEchoPush(nextBody, (echo) =>
          this.consumeDatalineSuppression(uin, credential.generation, echo),
        );
        if (suppressed.removed) {
          nextBody = suppressed.body;
          removed += suppressed.removed;
          this.filteredDatalineEchoes += suppressed.removed;
        }
      }
      if (!removed) return frame;
      const plain = buildServerPlain({ ...inner, body: nextBody, dataFlag: 0 });
      return buildServerFrame({ ...outer, plain, key });
    } catch (error) {
      if (filtering) this.lastRecallError = (error as Error).message;
      return frame;
    }
  }

  async deliver(uin: string, generation: string, identity: string, body: Buffer) {
    if (body.length > 8 * 1024 * 1024) throw new Error('同步事件过大');
    const tunnel = [...this.tunnels.values()]
      .reverse()
      .find((item) => item.template?.outer.uin === uin && item.template.generation === generation);
    if (!tunnel) throw new Error('等待 QQ 通过代理连接');
    const key = `${uin}:${generation}:${tunnel.id}:${identity}`;
    if (this.delivered.has(key)) return { delivered: true, duplicate: true };
    const started = Date.now();
    while (!tunnel.framer.atBoundary && !tunnel.client.destroyed && Date.now() - started < 10000)
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          tunnel.waiting.delete(done);
          resolve();
        };
        const timer = setTimeout(done, 500);
        tunnel.waiting.add(done);
      });
    const credential = this.credentials.get(uin);
    const template = tunnel.template;
    if (
      !credential ||
      credential.generation !== generation ||
      !template ||
      template.outer.uin !== uin ||
      template.generation !== generation ||
      !tunnel.framer.atBoundary ||
      tunnel.client.destroyed
    )
      throw new Error('QQ 会话已变化，等待重连');
    if (this.delivered.has(key)) return { delivered: true, duplicate: true };
    const plain = buildServerPlain({
      ...template.inner,
      sequence: 0x60000000 + (randomBytes(4).readUInt32BE() & 0x0fffffff),
      body,
      dataFlag: 0,
      retCode: 0,
    });
    const frame = buildServerFrame({
      ...template.outer,
      plain,
      key: Buffer.from(credential.key, 'hex'),
    });
    // 单线程同步 write 与上游 data 回调按事件循环串行，整帧追加在已识别边界。
    tunnel.client.write(frame);
    this.delivered.add(key);
    this.deliveredCount++;
    if (this.delivered.size > 10000) this.delivered.delete(this.delivered.values().next().value!);
    return { delivered: true, duplicate: false };
  }
}
