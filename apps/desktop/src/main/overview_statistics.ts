import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getLogger } from '@weq/service';
import { lockOwnerFile } from './account_instances';

const requireFromHere = createRequire(import.meta.url);
const logger = getLogger().child({ scope: 'overview-statistics' });
const CHECKPOINT_MS = 60_000;
const FLUSH_MS = 1_000;
const DAY_MS = 86_400_000;

type MessageDirection = 'received' | 'sent';
type MessageObservation = {
  source: string;
  direction: MessageDirection;
  identity: string;
  at: number;
};

interface IncomingMessage {
  kind: 'c2c' | 'group';
  conv: string;
  msgSeq: string | bigint;
  msgRandom?: string | bigint;
  senderUid: string;
  senderUin: string | bigint;
  sendTime: string | bigint;
}

interface Clock {
  wall(): number;
  steady(): number;
}

type RuntimeRow = { started_at: number; elapsed_ms: number };
type MessageTotals = {
  started_at: number;
  received: number;
  sent: number;
  last_received: number | null;
  received_24h: number;
  sent_24h: number;
};

export class OverviewStatistics {
  private db?: DatabaseSync;
  private clockOwner?: DatabaseSync;
  private activeSince: number | undefined;
  private sleeping = false;
  private pendingTime = 0;
  private readonly launchedAt: number;
  private pending = new Map<string, MessageObservation>();
  private readonly messageListeners = new Map<string, Set<() => void>>();
  private flushTimer?: ReturnType<typeof setTimeout>;
  private readonly checkpoints: ReturnType<typeof setInterval>;

  constructor(
    private readonly directory: string,
    private readonly clock: Clock = { wall: Date.now, steady: () => performance.now() },
  ) {
    this.launchedAt = clock.wall();
    this.runBackground(() => {
      this.claimClock();
      this.open();
    });
    this.checkpoints = setInterval(() => {
      this.runBackground(() => this.checkpoint());
      this.runBackground(() => this.flush());
    }, CHECKPOINT_MS).unref();
  }

  private claimClock() {
    if (this.clockOwner) return;
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.clockOwner = lockOwnerFile(join(this.directory, 'runtime-owner.sqlite')) ?? undefined;
    if (this.clockOwner && !this.sleeping) this.activeSince = this.clock.steady();
  }

  private open(): DatabaseSync {
    if (this.db) return this.db;
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    // Vite 的内置模块列表不识别 node:sqlite，交给宿主运行时加载。
    const { DatabaseSync } = requireFromHere('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(join(this.directory, 'overview.sqlite'));
    try {
      db.exec(`
        PRAGMA busy_timeout = 100;
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS runtime (
          id INTEGER PRIMARY KEY CHECK (id = 1), started_at INTEGER NOT NULL,
          elapsed_ms INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS message_totals (
          source TEXT PRIMARY KEY, started_at INTEGER NOT NULL,
          received INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL DEFAULT 0,
          last_received INTEGER
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS message_observations (
          source TEXT NOT NULL, direction TEXT NOT NULL, identity BLOB NOT NULL,
          observed_at INTEGER NOT NULL,
          PRIMARY KEY (source, direction, identity)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS message_observations_by_time
          ON message_observations (source, observed_at, direction);
        CREATE TRIGGER IF NOT EXISTS update_message_totals AFTER INSERT ON message_observations
        BEGIN
          INSERT INTO message_totals (source, started_at, received, sent, last_received)
          VALUES (NEW.source, NEW.observed_at, NEW.direction = 'received', NEW.direction = 'sent',
                  CASE WHEN NEW.direction = 'received' THEN NEW.observed_at END)
          ON CONFLICT (source) DO UPDATE SET
            started_at = MIN(started_at, excluded.started_at),
            received = received + excluded.received,
            sent = sent + excluded.sent,
            last_received = COALESCE(MAX(last_received, excluded.last_received),
                                     last_received, excluded.last_received);
        END;
      `);
      db.prepare('INSERT OR IGNORE INTO runtime (id, started_at) VALUES (1, ?)').run(
        this.launchedAt,
      );
      this.db = db;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private runBackground(action: () => void) {
    try {
      action();
    } catch (error) {
      logger.warn('保存总览统计失败', { error: String(error) });
    }
  }

  private consumeClock() {
    if (this.activeSince === undefined) return;
    const now = this.clock.steady();
    this.pendingTime += Math.max(0, now - this.activeSince);
    this.activeSince = now;
  }

  private persistClock() {
    const wholeMs = Math.floor(this.pendingTime);
    const db = this.open();
    if (!wholeMs) return;
    db.prepare('UPDATE runtime SET elapsed_ms = elapsed_ms + ? WHERE id = 1').run(wholeMs);
    this.pendingTime -= wholeMs;
  }

  checkpoint() {
    this.claimClock();
    if (!this.clockOwner) return;
    this.consumeClock();
    this.persistClock();
  }

  suspend = () => {
    this.consumeClock();
    this.activeSince = undefined;
    this.sleeping = true;
    if (this.clockOwner) this.runBackground(() => this.persistClock());
  };

  resume = () => {
    if (!this.sleeping) return;
    this.sleeping = false;
    if (this.clockOwner) this.activeSince = this.clock.steady();
    else this.runBackground(() => this.claimClock());
  };

  startSource(source: string) {
    this.runBackground(() => this.ensureSource(source));
  }

  private ensureSource(source: string) {
    this.open()
      .prepare('INSERT OR IGNORE INTO message_totals (source, started_at) VALUES (?, ?)')
      .run(source, this.clock.wall());
  }

  receive(
    source: string,
    self: { uid?: string; uin: string },
    row: IncomingMessage,
    at = this.clock.wall(),
    watchedSince = 0,
  ) {
    const senderUin = String(row.senderUin);
    if (
      !row.conv ||
      !/^u_[A-Za-z0-9_-]+$/.test(row.senderUid) ||
      row.senderUid === self.uid ||
      senderUin === self.uin
    )
      return;
    const sentAt = Number(row.sendTime) * 1000;
    const sequence = String(row.msgSeq);
    if (!Number.isSafeInteger(sentAt) || sentAt <= 0 || !/^[1-9]\d*$/.test(sequence)) return;
    // 本地库可能在网络恢复后晚到。排除监听前的历史，监听后的新插入不限投递延迟。
    if (sentAt < watchedSince) return;
    const randomValue = String(row.msgRandom ?? '');
    const random = /^-?\d{1,20}$/.test(randomValue) ? BigInt.asUintN(32, BigInt(randomValue)) : 0n;
    const identity = JSON.stringify([
      row.kind,
      row.conv,
      sequence,
      row.senderUid,
      random ? String(random) : sentAt,
    ]);
    this.queue({ source, direction: 'received', identity, at });
  }

  send(source: string, identity: string = randomUUID(), at = this.clock.wall()) {
    this.queue({ source, direction: 'sent', identity, at });
  }

  onMessagesChanged(source: string, listener: () => void): () => void {
    const listeners = this.messageListeners.get(source) ?? new Set<() => void>();
    listeners.add(listener);
    this.messageListeners.set(source, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size && this.messageListeners.get(source) === listeners)
        this.messageListeners.delete(source);
    };
  }

  private queue(observation: MessageObservation) {
    const key = JSON.stringify([observation.source, observation.direction, observation.identity]);
    if (!this.pending.has(key)) this.pending.set(key, observation);
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.runBackground(() => this.flush());
    }, FLUSH_MS).unref();
  }

  private flush() {
    if (!this.pending.size) return;
    const db = this.open();
    const insert = db.prepare(`
      INSERT OR IGNORE INTO message_observations (source, direction, identity, observed_at)
      VALUES (?, ?, ?, ?)
    `);
    const changed = new Set<string>();
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const { source, direction, identity, at } of this.pending.values()) {
        const { changes } = insert.run(
          source,
          direction,
          createHash('sha256').update(identity).digest(),
          at,
        );
        if (changes && this.messageListeners.has(source)) changed.add(source);
      }
      db.exec('COMMIT');
      this.pending.clear();
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    for (const source of changed) {
      for (const listener of this.messageListeners.get(source) ?? []) listener();
    }
  }

  snapshot(source?: string) {
    this.flush();
    const db = this.open();
    const saved = db
      .prepare('SELECT started_at, elapsed_ms FROM runtime WHERE id = 1')
      .get() as RuntimeRow;
    const active =
      this.activeSince === undefined ? 0 : Math.max(0, this.clock.steady() - this.activeSince);
    const runtime = {
      startedAt: saved.started_at,
      counting: this.activeSince !== undefined,
      totalSeconds: Math.floor((saved.elapsed_ms + this.pendingTime + active) / 1000),
    };
    if (!source) return { runtime, messages: null };
    const now = this.clock.wall();
    const readTotals = db.prepare(`
        SELECT started_at, received, sent, last_received, recent.*
        FROM message_totals CROSS JOIN (
          SELECT COUNT(*) FILTER (WHERE direction = 'received') AS received_24h,
                 COUNT(*) FILTER (WHERE direction = 'sent') AS sent_24h
          FROM message_observations WHERE source = ? AND observed_at > ? AND observed_at <= ?
        ) AS recent WHERE source = ?
      `);
    let totals = readTotals.get(source, now - DAY_MS, now, source) as MessageTotals | undefined;
    if (!totals) {
      this.ensureSource(source);
      totals = readTotals.get(source, now - DAY_MS, now, source) as MessageTotals;
    }
    return {
      runtime,
      messages: {
        startedAt: totals.started_at,
        received: totals.received,
        sent: totals.sent,
        received24h: totals.received_24h,
        sent24h: totals.sent_24h,
        lastReceivedAt: totals.last_received,
      },
    };
  }

  close() {
    clearInterval(this.checkpoints);
    clearTimeout(this.flushTimer);
    this.messageListeners.clear();
    if (this.clockOwner) this.runBackground(() => this.checkpoint());
    this.runBackground(() => this.flush());
    this.clockOwner?.close();
    this.db?.close();
  }
}

let hostStatistics: OverviewStatistics | undefined;

export function startOverviewStatistics(dataRoot: string) {
  hostStatistics ??= new OverviewStatistics(join(dataRoot, 'statistics'));
  return hostStatistics;
}

export function overviewStatistics(): OverviewStatistics | undefined {
  return hostStatistics;
}
