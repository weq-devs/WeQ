/**
 * 在线语音转写驱动（主进程），供聊天和即时导出共用。
 *
 * 原理（已验证）：`pttTrans.Trans{C2C,Group}PttReq` 是裸 SSO 命令，同步响应只回
 * 一个 ack；真正的转写文本随后由 `trpc.msg.olpush.OlPushService.MsgPush`
 * （msgType 528 / subType 61）异步推送 —— 而这条 push **不会回到我们自己建立的
 * 连接**（实测：同进程 `sendPacket` 收不到，只有网卡旁路抓包能看到）。
 *
 * 所以要拿文本必须「旁路抓包 + 发包」两手一起：
 *   1. arm —— 用账号的 SSO 物料（a2/d2/d2key/guid）起一个网卡抓包会话；
 *   2. transcribe —— 借同机 QQ 的凭据 `sendPacket` 发请求（并发可配），同时从
 *      抓包会话里捞 MsgPush 帧，按 `item.msgId == 请求 msgId` 归集文本。
 *
 * 即时导出可提前准备会话。聊天按需临时使用同账号会话，单独准备的会在操作结束后释放。
 */

import {
  encodePttTransReq,
  parsePttTransAck,
  parsePttTransPush,
  pttTransCmd,
  sendPacket,
} from '@weqbot/protocol';
import {
  getLogger,
  type OnlineTranscribeFn,
  type OnlineTranscribeOutcome,
  type OnlineTranscribeRequest,
  type StageLog,
} from '@weq/service';
import { getAppContext, requirePlatform } from './context/app_context';
import {
  prepareCaptureSession,
  startAccountCapture,
  isAccountCaptureCurrent,
  stopAccountCapture,
  takeAccountFrames,
  type AccountCaptureHandle,
} from './capture_session';
import { qqSyncStatus } from './qq_sync/runtime';

const logger = getLogger().child({ scope: 'online-transcribe' });

/** 单次转写批次的总等待上限（毫秒）—— 超过即把没拿到的丢给本地模型。 */
const BATCH_TIMEOUT_MS = 30_000;
/** 每次拉帧的等待窗口（毫秒）。 */
const POLL_WINDOW_MS = 800;
/** MsgPush 命令字（抓包帧按它过滤；识别 push 类型仍以 msgType/subType 为准）。 */
const MSG_PUSH_CMD = 'trpc.msg.olpush.OlPushService.MsgPush';

/** 同步代理已建立并持续解密 MsgPush 时提供的只读旁听源。 */
export interface QqSyncPushSource {
  isLiveConnected(): boolean;
  addLivePushListener(onPush: (body: Buffer) => void, onClosed?: () => void): () => void;
}

type ResolveQqSyncSource = (uin: string) => Promise<QqSyncPushSource | null>;

/** 一次在线转写会话：优先复用同步代理的已解密推送流，否则使用网卡抓包句柄。 */
type ArmedSession =
  | {
      mode: 'qq-sync';
      uin: string;
      pid: number;
      hasD2Key: boolean;
      sync: QqSyncPushSource;
    }
  | {
      mode: 'capture';
      uin: string;
      handle: AccountCaptureHandle;
      /** 已消费到的帧游标（arm 时先排空存量，避免历史帧干扰）。 */
      cursor: number;
    };

async function resolveDefaultQqSyncSource(uin: string): Promise<QqSyncPushSource | null> {
  if (typeof getAppContext !== 'function') return null;
  const ctx = getAppContext();
  const sync = ctx.services?.qqClientSync;
  const root = ctx.bootstrap?.qqSyncRoot;
  if (!sync || !root || String(ctx.account?.context.uin ?? '') !== uin || !sync.isLiveConnected()) {
    return null;
  }
  try {
    const status = await qqSyncStatus(root);
    if (!status.running || !status.accounts.includes(uin)) return null;
  } catch {
    return null;
  }
  return sync.isLiveConnected() ? sync : null;
}

export class OnlineVoiceTranscriber {
  private armed: ArmedSession | null = null;
  private exportArmed = false;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly resolveQqSync: ResolveQqSyncSource = resolveDefaultQqSyncSource) {}

  private run<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.tail.then(operation);
    this.tail = task.catch(() => undefined);
    return task;
  }

  private isSessionCurrent(session: ArmedSession | null): boolean {
    if (!session) return false;
    return session.mode === 'qq-sync'
      ? session.sync.isLiveConnected()
      : isAccountCaptureCurrent(session.handle);
  }

  /** 当前账号是否可直接复用 QQ 同步代理的实时推送流完成在线转写。 */
  async canUseQqSync(uin: string): Promise<boolean> {
    return (await this.resolveQqSync(uin)) !== null;
  }

  async transcribeOne(
    uin: string,
    request: OnlineTranscribeRequest,
    checkAccount: () => void,
  ): Promise<string | undefined> {
    return this.run(async () => {
      checkAccount();
      const borrowed = this.armed?.uin === uin && this.isSessionCurrent(this.armed);
      if (this.isArmed() && !borrowed) throw new Error('另一个语音转写会话仍在运行，请稍后重试。');
      try {
        if (!borrowed) await this.armSession(uin, checkAccount);
        checkAccount();
        const result = await this.transcribeBatch([request], 1);
        checkAccount();
        return result.texts[request.fileName];
      } finally {
        if (!borrowed) await this.disarmSession();
      }
    });
  }

  /** 当前是否已 arm（供 UI 状态查询）。 */
  isArmed(): boolean {
    return Boolean(this.exportArmed && this.isSessionCurrent(this.armed));
  }

  armedUin(): string | null {
    return this.armed?.uin ?? null;
  }

  /**
   * arm 抓包会话：探测后端（Windows 缺 Npcap 会抛引导文案）→ 登记 SSO 物料拿
   * d2key → 起抓包并排空存量帧。同一个账号重复 arm 会先 disarm 旧的。
   */
  arm(uin: string, checkAccount?: () => void) {
    return this.run(async () => {
      const session = await this.armSession(uin, checkAccount);
      this.exportArmed = true;
      return session;
    });
  }

  private async armSession(
    uin: string,
    checkAccount?: () => void,
  ): Promise<{ pid: number; elevated: boolean; hasD2Key: boolean }> {
    checkAccount?.();
    if (this.armed && this.armed.uin === uin && this.isSessionCurrent(this.armed)) {
      if (this.armed.mode === 'qq-sync') {
        return {
          pid: this.armed.pid,
          elevated: false,
          hasD2Key: this.armed.hasD2Key,
        };
      }
      return {
        pid: this.armed.handle.pid,
        elevated: this.armed.handle.elevated,
        hasD2Key: this.armed.handle.hasD2Key,
      };
    }
    await this.disarmSession();
    const qqSync = await this.resolveQqSync(uin);
    if (qqSync) {
      const { pid, d2Key } = await prepareCaptureSession(uin);
      if (!d2Key) {
        throw new Error('未能获取该账号的会话密钥（d2key），无法解密在线转写结果');
      }
      checkAccount?.();
      if (qqSync.isLiveConnected()) {
        this.armed = { mode: 'qq-sync', uin, pid, hasD2Key: true, sync: qqSync };
        logger.info('online transcribe armed', {
          event: 'online-transcribe-armed',
          uin,
          pid,
          elevated: false,
          transport: 'qq-sync',
        });
        return { pid, elevated: false, hasD2Key: true };
      }
    }
    const handle = await startAccountCapture(uin);
    if (!handle.hasD2Key) {
      // 没有 d2key 就解不开 push 的密文 —— 直接停掉并报错，别让导出空等。
      await stopAccountCapture(handle.pid, handle.sessionId);
      throw new Error('未能获取该账号的会话密钥（d2key），无法解密在线转写结果');
    }
    // 排空 arm 之前网卡上已有的帧，把游标推到当前末尾。
    let cursor = 0;
    try {
      const batch = await takeAccountFrames(handle.pid, { waitMs: 0, sessionId: handle.sessionId });
      cursor = batch.nextCursor;
    } catch {
      cursor = 0;
    }
    try {
      checkAccount?.();
    } catch (error) {
      await stopAccountCapture(handle.pid, handle.sessionId);
      throw error;
    }
    this.armed = { mode: 'capture', uin, handle, cursor };
    logger.info('online transcribe armed', {
      event: 'online-transcribe-armed',
      uin,
      pid: handle.pid,
      elevated: handle.elevated,
      transport: 'capture',
    });
    return { pid: handle.pid, elevated: handle.elevated, hasD2Key: handle.hasD2Key };
  }

  /** 停抓包会话并清空状态（幂等）。 */
  disarm(uin?: string): Promise<void> {
    return this.run(async () => {
      if (!uin || this.armed?.uin === uin) await this.disarmSession();
    });
  }

  private async disarmSession(): Promise<void> {
    const armed = this.armed;
    this.armed = null;
    this.exportArmed = false;
    if (!armed) return;
    if (armed.mode === 'capture') {
      try {
        await stopAccountCapture(armed.handle.pid, armed.handle.sessionId);
      } catch {
        /* best-effort */
      }
    }
    logger.info('online transcribe disarmed', {
      event: 'online-transcribe-disarmed',
      uin: armed.uin,
      pid: armed.mode === 'qq-sync' ? armed.pid : armed.handle.pid,
      transport: armed.mode,
    });
  }

  /**
   * 一批语音的在线转写：并发发请求 → 从抓包帧里按 msgId 捞 push。
   * 拿到文本的进 `texts`，ack 非 0 / 超时没等到 push 的进 `missing`（交本地模型）。
   * 未 arm 时抛错 —— 导出阶段会整体回退本地。
   */
  transcribeFor(uin: string): OnlineTranscribeFn {
    return (requests, concurrency, onLog) =>
      this.run(() => {
        if (!this.isArmed() || this.armedUin() !== uin)
          throw new Error('当前账号的 QQ 在线转写未就绪。');
        return this.transcribeBatch(requests, concurrency, onLog);
      });
  }

  private async transcribeBatch(
    reqs: OnlineTranscribeRequest[],
    concurrency: number,
    onLog?: StageLog,
  ): Promise<OnlineTranscribeOutcome> {
    const armed = this.armed;
    if (!armed || !this.isSessionCurrent(armed)) {
      throw new Error('在线转写未开启（抓包会话未 arm）');
    }
    const sender = requirePlatform().native.ntHelper;
    const pid = armed.mode === 'qq-sync' ? armed.pid : armed.handle.pid;
    const texts: Record<string, string> = {};
    const missing = new Set<string>();
    const pending = new Map<string, OnlineTranscribeRequest>();
    const expectedIds = new Set(reqs.map((req) => req.msgId));
    const arrived = new Map<string, string>();
    let liveClosed = false;
    let wakeLive: (() => void) | undefined;
    const unsubscribe =
      armed.mode === 'qq-sync'
        ? armed.sync.addLivePushListener(
            (body) => {
              const push = parsePttTransPush(new Uint8Array(body));
              if (!push) return;
              const id = push.msgId.toString();
              const req = pending.get(id);
              if (req) {
                texts[req.fileName] = push.text;
                pending.delete(id);
                if (pending.size === 0) wakeLive?.();
              } else if (expectedIds.has(id)) {
                arrived.set(id, push.text);
              }
            },
            () => {
              liveClosed = true;
              wakeLive?.();
            },
          )
        : undefined;
    try {
      return await this.runTranscribeBatch(
        armed,
        sender,
        pid,
        reqs,
        concurrency,
        texts,
        missing,
        pending,
        arrived,
        () => liveClosed,
        (wake) => {
          wakeLive = wake;
        },
        onLog,
      );
    } finally {
      wakeLive = undefined;
      unsubscribe?.();
    }
  }

  private async runTranscribeBatch(
    armed: ArmedSession,
    sender: ReturnType<typeof requirePlatform>['native']['ntHelper'],
    pid: number,
    reqs: OnlineTranscribeRequest[],
    concurrency: number,
    texts: Record<string, string>,
    missing: Set<string>,
    pending: Map<string, OnlineTranscribeRequest>,
    arrived: Map<string, string>,
    isLiveClosed: () => boolean,
    setWakeLive: (wake: (() => void) | undefined) => void,
    onLog?: StageLog,
  ): Promise<OnlineTranscribeOutcome> {
    const limit = Math.max(1, Math.min(concurrency | 0 || 5, 32));
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, reqs.length) }, async () => {
      for (;;) {
        const req = reqs[next++];
        if (!req) break;
        try {
          const cmd = pttTransCmd(req.isGroup);
          const body = encodePttTransReq({
            isGroup: req.isGroup,
            msgId: req.msgId,
            senderUin: req.senderUin,
            peerUin: req.peerUin,
            uuid: req.uuid,
            md5: req.md5,
            duration: req.duration,
            size: req.size,
            format: req.format,
            eventType: req.eventType,
            fileId: req.fileId,
          });
          const reply = await sendPacket(sender, pid, cmd, body);
          // ack errCode 非 0 = 语音过期 / 服务端拒绝，不会再有 push —— 直接本地补。
          const ack = parsePttTransAck(new Uint8Array(reply), req.isGroup);
          if (ack && ack.errCode !== 0) {
            onLog?.(`在线转写被拒（errCode=${ack.errCode}）：${req.fileName}`, 'warn');
            missing.add(req.fileName);
            continue;
          }
          const early = arrived.get(req.msgId);
          if (early !== undefined) {
            texts[req.fileName] = early;
            arrived.delete(req.msgId);
          } else {
            pending.set(req.msgId, req);
          }
        } catch (e) {
          onLog?.(
            `在线转写发包失败：${req.fileName}（${e instanceof Error ? e.message : String(e)}）`,
            'warn',
          );
          missing.add(req.fileName);
        }
      }
    });
    await Promise.all(workers);

    if (pending.size === 0) {
      return { texts, missing: [...missing] };
    }

    if (armed.mode === 'qq-sync') {
      if (!isLiveClosed() && armed.sync.isLiveConnected()) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            setWakeLive(undefined);
            resolve();
          }, BATCH_TIMEOUT_MS);
          const wake = () => {
            clearTimeout(timer);
            setWakeLive(undefined);
            resolve();
          };
          setWakeLive(wake);
          if (pending.size === 0 || isLiveClosed() || !armed.sync.isLiveConnected()) {
            wake();
          }
        });
      }
      if (isLiveClosed() && pending.size > 0) {
        onLog?.('QQ 同步代理实时推送连接已断开，剩余语音交回本地模型。', 'warn');
      }
    } else {
      await this.pollCapturePushes(armed, pending, texts, onLog);
    }

    for (const req of pending.values()) {
      missing.add(req.fileName);
      onLog?.(`在线转写超时未收到结果：${req.fileName}`, 'warn');
    }
    return { texts, missing: [...missing] };
  }

  private async pollCapturePushes(
    armed: Extract<ArmedSession, { mode: 'capture' }>,
    pending: Map<string, OnlineTranscribeRequest>,
    texts: Record<string, string>,
    onLog?: StageLog,
  ): Promise<void> {
    // ---- 捞 push：按 msgId 归集 ----
    const deadline = Date.now() + BATCH_TIMEOUT_MS;
    let cursor = armed.cursor;
    while (pending.size > 0 && Date.now() < deadline) {
      let batch: Awaited<ReturnType<typeof takeAccountFrames>>;
      try {
        batch = await takeAccountFrames(armed.handle.pid, {
          sessionId: armed.handle.sessionId,
          cursor,
          waitMs: Math.min(POLL_WINDOW_MS, Math.max(0, deadline - Date.now())),
        });
      } catch (e) {
        onLog?.(`拉取抓包帧失败：${e instanceof Error ? e.message : String(e)}`, 'warn');
        break;
      }
      cursor = batch.nextCursor;
      for (const frame of batch.frames) {
        if (frame.cmd !== MSG_PUSH_CMD || !frame.bodyHex) continue;
        const push = parsePttTransPush(new Uint8Array(Buffer.from(frame.bodyHex, 'hex')));
        if (!push) continue;
        const req = pending.get(push.msgId.toString());
        if (!req) continue;
        texts[req.fileName] = push.text;
        pending.delete(req.msgId);
      }
    }
    armed.cursor = cursor;
  }
}

/** 全局单例（一次只服务一个打开账号；arm/disarm 由 IPC 控制）。 */
export const onlineTranscriber = new OnlineVoiceTranscriber();
