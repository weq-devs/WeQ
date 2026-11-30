/**
 * Anti-recall — the SQL-trigger layer that defeats QQ message recall in place.
 *
 * ── How QQ recall works on disk ──────────────────────────────────────────────
 * A recall is NOT a delete: QQ rewrites the original message row IN PLACE. Two
 * writes actually happen (proven by probing the live DB, see
 * db/test/anti_recall_trigger.ts + inspect_revoke_rows.ts):
 *   1. the 40800 body (message content) is overwritten with a revoke gray-tip,
 *      while 40011/40012 (type) still hold the original values;
 *   2. 40011/40012 are flipped to (5, 4) — the exclusive recall fingerprint.
 * Column 40002 (msgRandom) is left UNTOUCHED across both writes
 * (db/test/compare_recall_40002.ts).
 *
 * ── The trigger ─────────────────────────────────────────────────────────────
 * We install a `BEFORE UPDATE` trigger that does `SELECT RAISE(IGNORE)` — which
 * silently abandons just that row's UPDATE. QQ's write still returns "success"
 * (no error → no crash), but the original message is left intact on disk, so WeQ
 * (and QQ after a restart) keep reading the real message.
 *
 * The trigger fires only when ALL of these hold:
 *   • `OLD."40002" IS NEW."40002"` — msgRandom UNCHANGED. This is the crucial
 *     "is this a recall or a WeQ edit?" test. QQ's recall never touches 40002;
 *     WeQ's own body edits (C2cMsgDb/GroupMsgDb.updateMsgBody) deliberately bump
 *     40002 to a fresh random, so they slip past this trigger while QQ recall is
 *     caught. Without this guard the trigger would eat WeQ's own edits.
 *   • the row's conversation key is in the user-selected set (session filter):
 *     c2c/dataline filter on 40021 (peer uid), group filters on 40027 (群号).
 *   • OLD is a REAL message — its 40800 first element is NOT a gray-tip
 *     (elementType ≠ 8). This is the load-bearing narrowing: if OLD is already a
 *     gray-tip, the real content never existed on this machine (a placeholder
 *     stub for un-fetched history, an offline-period recall, or a row QQ is
 *     backfilling from the server) — cancelling that write saves nothing and
 *     actively breaks QQ's lazy backfill, which is what made "nearby normal
 *     messages get flagged as admin-recalled". So we only ever touch a row that
 *     still holds real content.
 *   • AND that same write turns it INTO a recall gray-tip — NEW's 40800 first
 *     element IS a gray-tip (elementType = 8), OR the (5,4) type flip is
 *     happening (belt-and-suspenders for a settle write that only moves the type
 *     columns). Note a recall can settle as 2/1 with a gray-tip body, NOT always
 *     5/4 — so "first element = 8" is the primary test, not the type columns.
 *
 *     Both the recall-catches-all and the no-false-positives claims are measured
 *     on the live DB: db/test/scan_recall_signature.ts (recall set ⊆ {first
 *     element = 8}, miss-bound = 0 across all three tables) +
 *     db/test/scan_recall_anomaly.ts (normal messages are overwhelmingly first
 *     element 01/02/07; the other gray-tips — 戳一戳 5/12, system 5/8, 精华 5/1 —
 *     arrive as INSERTs, never as a real-message→gray-tip UPDATE, so the OLD≠8
 *     premise keeps them out).
 *
 *     NOT guarded (deliberately), each a former false-positive source:
 *   • `NEW.40800 IS NOT OLD.40800` (any body rewrite) — blocked edits, media
 *     rkey backfill, placeholder-stub completion, AND server backfill writing
 *     real content (the last one is what recalled nearby innocent messages).
 *   • `NEW.40900 IS NOT OLD.40900` (forward/reply preview cache) — QQ lazily
 *     backfills it from the server; recall never writes it (audited 0→0). Guarding
 *     it only stopped WeQ from ever seeing merged-forward content.
 *
 * WeQ's own delete/restore (writeMsgType → 40011/40012 only, never 5/4, never
 * 40800/40002) is therefore NOT blocked.
 *
 * ── Scope & lifecycle ───────────────────────────────────────────────────────
 * One trigger per message table, named `weq_anti_recall_{c2c,group,dataline}`.
 * {@link AntiRecallDb.reconcile} is the single entry point: given the full set
 * of selected conversations it (re)creates the triggers for tables that have a
 * selection and drops the triggers for tables that don't — so toggling the
 * feature off, or changing the selection, is just another `reconcile` call.
 *
 *   ⚠️  Writes hit QQ's live nt_msg.db. Prefer to run with QQ CLOSED: QQ only
 *       re-reads the schema on boot, so a freshly installed trigger reliably
 *       takes effect after the next QQ start. The service layer enforces this.
 *
 * ── Reserved for a later round (intentionally NOT implemented here) ──────────
 * Right now the trigger only *cancels* the recall. A future round wants a
 * customisable hook — e.g. instead of a bare cancel, insert a "对方尝试撤回以上消息"
 * gray tip, or run a user-defined action. That needs a crafted 40800 blob that
 * respects the UNIQUE indexes and is a separate, larger step; the trigger shape
 * here (a WHEN-gated BEFORE UPDATE) is deliberately the right seam to hang it on.
 */

import type { DatabaseAlgorithms, NtHelperBinding } from '@weq/native';
import { QqDb } from '../qq_db';

/** Which chat type a selected conversation belongs to. */
export type AntiRecallKind = 'c2c' | 'group' | 'dataline';

/** One conversation the user chose to protect from recall. */
export interface AntiRecallTarget {
  kind: AntiRecallKind;
  /** Conversation key: peer uid (c2c/dataline) or group code (group). */
  id: string;
}

/** A currently-installed trigger, as reported by {@link AntiRecallDb.status}. */
export interface AntiRecallTriggerInfo {
  /** Trigger name, e.g. `weq_anti_recall_c2c`. */
  name: string;
  /** Table it guards. */
  table: string;
}

export interface AntiRecallInstalledTrigger extends AntiRecallTriggerInfo {
  sql: string;
}

export interface AntiRecallRuleStatus {
  state: 'none' | 'installed' | 'missing' | 'partial' | 'mismatch' | 'residual';
  byKind: Record<AntiRecallKind, 'none' | 'installed' | 'missing' | 'mismatch' | 'residual'>;
}

/**
 * One recorded recall, read back from the `weq_recall_log` table the trigger
 * writes to. This is the read side of the anti-recall feature: the trigger
 * (below) records every recall it intercepts; {@link AntiRecallDb.listRecalls}
 * reads them so the UI can flag "this message was recalled — by whom".
 *
 * The original message itself is NOT here — the trigger cancels QQ's recall in
 * place, so the real row survives untouched in the message table and renders
 * normally. `origBody` (the pre-recall body blob) is kept in the log purely as a
 * lossless backstop and is intentionally not surfaced here.
 */
export interface RecallLogRow {
  /** Recalled message's 40001 (msgId), as a decimal string. */
  msgid: string;
  /** Conversation key: peer uid (c2c/dataline) or group code (group). */
  conv: string;
  /** Which table it came from. */
  kind: AntiRecallKind;
  /** Original author's uid (OLD.40020). */
  senderUid: string;
  /**
   * Who performed the recall (extracted from the recall gray-tip). Equals
   * {@link senderUid} for a self-recall; differs when an admin recalled someone
   * else's message. May be '' if extraction failed.
   */
  revokeUid: string;
  /** Original message seq (OLD.40003), as a decimal string. */
  origSeq: string;
  /** When the recall was intercepted (unix seconds). */
  recallTs: number;
}

export interface RecallCursor {
  recallTs: number;
  msgId?: bigint;
}

export interface RecallBaseline {
  recallTs: number;
  seen: Set<string>;
}

export const RECALL_UNREAD_INDEX = 'weq_recall_by_conversation_seq';

/**
 * One conversation that has recorded recalls — a row of the 「撤回记录」目录
 * (per-conversation summary), not an individual recall.
 */
export interface RecallConvSummary {
  /** Conversation key: peer uid (c2c/dataline) or group code (group). */
  conv: string;
  /** Which table the recalls came from. */
  kind: AntiRecallKind;
  /** How many recalls are recorded for this conversation. */
  count: number;
  /** Most recent recall timestamp in this conversation (unix seconds, 0 = unknown). */
  lastTs: number;
}

interface TableSpec {
  kind: AntiRecallKind;
  table: string;
  /** Column holding the conversation key for the session filter. */
  filterCol: string;
  /**
   * True when `filterCol` stores its key as an INTEGER (group's 40027 群号),
   * false when it's TEXT (c2c/dataline's 40021 peer uid).
   *
   * This is load-bearing, and the reason group recall silently slipped past the
   * trigger for a while: inside a trigger, `OLD."col"` is an EXPRESSION and does
   * NOT carry the table column's affinity (proven with an audit trigger on the
   * live DB — db/test/diag_audit_trigger.ts). So `OLD."40027" IN ('673646675')`
   * compares INTEGER 673646675 against TEXT '673646675', which SQLite deems
   * unequal (different storage classes) → the WHEN never matched → recall went
   * through. A plain `SELECT … WHERE "40027" IN ('…')` DOES match (the real
   * table column applies NUMERIC affinity), which is exactly why every SELECT
   * probe misled us. Fix: emit the IN-list as bare integer literals for numeric
   * filter columns so it's INTEGER-vs-INTEGER. TEXT columns keep quoted string
   * literals.
   */
  filterNumeric: boolean;
  trigger: string;
}

/** The three message tables and how each is filtered by conversation. */
const TABLE_SPECS: readonly TableSpec[] = [
  {
    kind: 'c2c',
    table: 'c2c_msg_table',
    filterCol: '40021',
    filterNumeric: false,
    trigger: 'weq_anti_recall_c2c',
  },
  {
    kind: 'group',
    table: 'group_msg_table',
    filterCol: '40027',
    filterNumeric: true,
    trigger: 'weq_anti_recall_group',
  },
  {
    kind: 'dataline',
    table: 'dataline_msg_table',
    filterCol: '40021',
    filterNumeric: false,
    trigger: 'weq_anti_recall_dataline',
  },
] as const;

/** Quote a value as a SQL string literal (single quotes, doubled to escape). */
function sqlStr(v: string): string {
  return `'${v.replace(/'/g, "''")}'`;
}

/** Returns the trigger names from the same plan the installer uses, without reading the database. */
export function expectedAntiRecallTriggers(
  allConversations: boolean,
  targets: readonly AntiRecallTarget[],
): AntiRecallTriggerInfo[] {
  return plannedTriggers(targets, allConversations).flatMap(({ spec, sql }) =>
    sql === null ? [] : [{ name: spec.trigger, table: spec.table }],
  );
}

/** Map one positional `weq_recall_log` row to a {@link RecallLogRow}. */
function mapRecallRow(r: unknown[]): RecallLogRow {
  return {
    msgid: String(r[0]),
    conv: String(r[1]),
    kind: String(r[2]) as AntiRecallKind,
    senderUid: String(r[3] ?? ''),
    revokeUid: String(r[4] ?? ''),
    origSeq: String(r[5] ?? ''),
    recallTs: Number(r[6] ?? 0),
  };
}

/**
 * Coerce one `weq_recall_log.msgid` cell to a `bigint`, WITHOUT going through
 * `Number`. `msgid` is QQ's 40001 — a full 64-bit integer around 7.7e18, far
 * past `2^53`. `Number(…)` silently rounds such values down, which used to make
 * the notification cursor in the service layer get stuck *below* the newest
 * row: `WHERE msgid > cursor` then kept re-matching it, so the same recall
 * re-notified on every db change. Keep every step of the cursor bigint.
 *
 * The native binding already returns SQL INTEGER as `bigint` (i64) — that
 * branch is the production path; the number/string branches just keep this
 * tolerant of the offline sqlite stub or any driver handing back a JS number.
 */
function toBigIntMsgId(v: unknown): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(Math.trunc(v));
  if (typeof v === 'string' && /^-?\d+$/.test(v)) return BigInt(v);
  return 0n;
}

/**
 * Render one conversation id as a SQL literal for the IN-list, matching the
 * filter column's storage class (see {@link TableSpec.filterNumeric}).
 *
 * For a numeric column we emit a BARE INTEGER. A group id is always all-digits;
 * anything else (e.g. a stray `u_…` uid the renderer mis-tagged as group) can't
 * live in an INTEGER 40027 anyway, so we drop it rather than emit a quoted value
 * that would (a) re-introduce the affinity mismatch and (b) never match. TEXT
 * columns keep quoted string literals.
 */
function sqlLiteral(id: string, numeric: boolean): string | null {
  if (!numeric) return sqlStr(id);
  return /^[0-9]+$/.test(id) ? id : null;
}

// ── 补插灰条 + 记录表的常量 ──────────────────────────────────────────────────

/** 撤回记录表名（我们自己的表，QQ 不认识、不会碰）。 */
const RECALL_LOG_TABLE = 'weq_recall_log';

/**
 * 撤回记录表 DDL。见 docs/anti-recall.md「记录表」。
 *
 * msgid 设为 PRIMARY KEY —— trigger 按 msgid 去重，QQ 撤回是**单事务
 * 3 连击 UPDATE**（body 逐步 52→88→…），每击都命中 trigger，靠 msgid 主键天然去重，
 * 同一条被撤消息只留一行。recall_ts 用首次记下的时刻，后续写入可以补齐撤回者。
 */
const RECALL_LOG_DDL = `CREATE TABLE IF NOT EXISTS ${RECALL_LOG_TABLE} (
  msgid       INTEGER PRIMARY KEY,   -- 被撤消息 40001（去重键）
  conv        TEXT,      -- 会话标识: group=40027 / c2c·dataline=40021
  table_kind  TEXT,      -- 'c2c' | 'group' | 'dataline'
  sender_uid  TEXT,      -- 原作者 OLD.40020
  revoke_uid  TEXT,      -- 操作者(谁撤的)，从 NEW.40800 的 baa517(47703) 提取；自撤=sender，他撤=管理员
  orig_seq    INTEGER,   -- OLD.40003
  recall_ts   INTEGER,   -- 撤回发生时刻(unix秒)
  orig_body   BLOB,      -- OLD.40800 原文(无损保底)
  graytip_done INTEGER DEFAULT 0     -- WeQ JS 是否已补插灰条（0=待补插，轮询游标用）
)`;

/**
 * 从 NEW.40800（撤回灰条 protobuf）提取**操作者（谁撤的）**uid 的 SQL 表达式。
 *
 * ⚠️ 字段易反，已用真库坐实（diag_recall_operator.ts，group 他撤样本 12/12 一致）：
 *   • baa517 (field 47703) = **操作者 / 谁撤的**  ← 就是这里要的 revoke_uid
 *   • c2a517 (field 47704) = **原发送者**（恒等于 OLD.40020 原作者）
 * 自撤时两者相等，所以旧代码误抽 c2a517 也“看起来对”；但管理员撤他人时 c2a517 恒
 * ==40020 → sameSender 恒 true → UI 误显示「对方撤回」。故必须抽 baa517。
 *
 * 仅提取长度为 24B 的 UID。字段为空或截断时取空串，避免误读后续字段。
 * 真库覆盖率 100%（scan_recall_signature.ts：baa517 与 c2a517 均覆盖整个撤回集合）。
 */
const REVOKE_UID_TAG_AT = `instr(NEW."40800", X'baa51718')`;
const REVOKE_UID_BYTES = `substr(NEW."40800", ${REVOKE_UID_TAG_AT} + 4, 24)`;
const REVOKE_UID_EXPR =
  `CASE WHEN ${REVOKE_UID_TAG_AT} > 0 AND length(${REVOKE_UID_BYTES}) = 24` +
  ` THEN CAST(${REVOKE_UID_BYTES} AS TEXT) ELSE '' END`;

/**
 * SQL 判定：`alias`(OLD/NEW) 行的 40800 **首个 element 是灰条**（elementType=8）。
 *
 * 40800 里首个 element 的 field 45002(elementType) wire tag = X'd0fc15'，其值恒为
 * 单字节（类型编号 1~8 < 128）。定位 tag 后 `+3` 跳过 3B tag、切 1 字节 == X'08'。
 * 与 {@link REVOKE_UID_EXPR} 同招（instr+substr），不解完整 protobuf。
 *
 * 这是收窄判据的基石。真库全量扫描（scan_recall_signature.ts / scan_recall_anomaly.ts）：
 *   • 撤回集合(5/4 ∪ c2a517) ⊆ {首元素=8}，漏判上界 = 0 → NEW 首元素=8 抓撤回不漏。
 *   • 正常消息首元素压倒性是 01(文本)/02(图)/07(引用)，08 单独一档 → OLD≠8 前提稳固。
 *   • 撤回可 settle 成 2/1（非 5/4！你上次审计撤的那条 msg=…592563 就是 2/1+灰条），
 *     故用「首元素=8」比旧的「5/4」更可靠（5/4 会漏这类，首元素=8 抓得住）。
 */
function firstElemIsGrayTip(alias: 'OLD' | 'NEW'): string {
  const body = `${alias}."40800"`;
  return `(instr(${body}, X'd0fc15') > 0 AND substr(${body}, instr(${body}, X'd0fc15') + 3, 1) = X'08')`;
}

/** 撤回灰条是 45002=8、45003=1。只检查首元素，避免把后续元素的子类型算进去。 */
function firstElemIsRecallTip(): string {
  const body = 'NEW."40800"';
  const afterElementType = `substr(${body}, instr(${body}, X'd0fc15') + 4)`;
  const subTypeAt = `instr(${afterElementType}, X'd8fc15')`;
  return `(${firstElemIsGrayTip('NEW')} AND ${subTypeAt} > 0
    AND substr(${afterElementType}, ${subTypeAt} + 3, 1) = X'01'
    AND instr(substr(${afterElementType}, 1, ${subTypeAt} - 1), X'd0fc15') = 0)`;
}

/**
 * Build the `CREATE TRIGGER` statement for one table, gated on the given
 * conversation ids. `ids === null` means "protect every conversation" (永久
 * 全选) — the `AND OLD."col" IN (...)` clause is omitted entirely so the
 * trigger fires for the whole table. Otherwise `ids` must be non-empty — the
 * caller drops (not creates) the trigger for tables with no selection.
 *
 * ── 判据（收窄版，真库数据驱动，见上方 firstElemIsGrayTip）──────────────────────
 * FIRE（拦截+RAISE）当且仅当，一次 UPDATE 把「真消息就地改写成撤回灰条」：
 *   • OLD.40002 IS NEW.40002        —— msgRandom 不变，放行 WeQ 自己的编辑。
 *   • 会话命中用户勾选集。
 *   • NOT firstElemIsGrayTip(OLD)   —— OLD 是**真消息**（首元素≠8）。这是关键：
 *       若 OLD 已是灰条（占位空 stub / 离线期撤回 / backfill 目标），本机从没有过真
 *       内容，拦它毫无意义且会破坏 QQ 的懒加载 backfill —— 一律放行。
 *   • firstElemIsGrayTip(NEW) 或 5/4 翻转 —— 本次写正把它变成撤回灰条。
 *
 * 相比旧判据（body 变 OR 900 变 OR 5/4）去掉了两个误伤源：
 *   • `NEW.40800 IS NOT OLD.40800`：任何 body 改写都拦 → 误伤编辑 / rkey 回填 /
 *     占位空补写 / backfill 写真内容（后者还导致「附近正常消息被误判管理员撤回」）。
 *   • `NEW.40900 IS NOT OLD.40900`：拦转发/引用缓存回填 → WeQ 看不到合并转发。
 * 真库量化：撤回召回 100%(漏判上界 0)，正常消息零结构性误伤（其它灰条走 INSERT 或
 * OLD 本就是灰条，均不满足「OLD 真消息 → NEW 灰条」）。
 *
 * 有撤回者或明确是撤回子类型才记入日志。只有行类型翻转或通用灰条时继续保留原文，
 * 等 QQ 写入足够信息再记；若先记下了撤回，后续写入也可以补齐撤回者。
 *
 * Returns `null` when, after rendering to storage-class-correct literals, no id
 * survives (e.g. a numeric table handed only non-numeric ids). An empty IN-list
 * would be `IN ()` — a syntax error — so the caller treats null as "nothing to
 * install for this table".
 */
function createTriggerSql(spec: TableSpec, ids: readonly string[] | null): string | null {
  let filterClause = '';
  if (ids !== null) {
    const inList = ids
      .map((id) => sqlLiteral(id, spec.filterNumeric))
      .filter((lit): lit is string => lit !== null)
      .join(', ');
    if (inList === '') return null;
    filterClause = `\n  AND OLD."${spec.filterCol}" IN (${inList})`;
  }

  return `CREATE TRIGGER ${spec.trigger}
BEFORE UPDATE ON ${spec.table}
WHEN OLD."40002" IS NEW."40002"${filterClause}
  AND NOT ${firstElemIsGrayTip('OLD')}
  AND (
    ${firstElemIsGrayTip('NEW')}
    OR (NEW."40011" = 5 AND NEW."40012" = 4
        AND (IFNULL(OLD."40011", -1) <> 5 OR IFNULL(OLD."40012", -1) <> 4))
  )
BEGIN
  -- ① 记录一笔（无损保底：原文 blob + 谁发的 + 谁撤的 + seq + 时刻）。
  --    撤回是同一条消息的多次就地 UPDATE，每击都命中；msgid 是主键 + OR IGNORE →
  --    同一条被撤消息只留一行。已确认撤回但没有撤回者时，先留空。
  INSERT INTO ${RECALL_LOG_TABLE}
    (msgid, conv, table_kind, sender_uid, revoke_uid, orig_seq, recall_ts, orig_body)
    SELECT OLD."40001", CAST(OLD."${spec.filterCol}" AS TEXT), '${spec.kind}',
           OLD."40020", ${REVOKE_UID_EXPR}, OLD."40003", strftime('%s','now'), OLD."40800"
    WHERE ${REVOKE_UID_EXPR} <> '' OR ${firstElemIsRecallTip()}
    ON CONFLICT(msgid) DO UPDATE SET revoke_uid = excluded.revoke_uid
    WHERE coalesce(${RECALL_LOG_TABLE}.revoke_uid, '') = '' AND excluded.revoke_uid <> '';
  -- ② 取消这次撤回的 UPDATE，原消息原地保留。
  --    ⚠️ 灰条补插绝不能在这里做「INSERT 同表」——已验证：QQ 单事务多击 UPDATE 下，
  --    RAISE(IGNORE) 会把同事务里补插的 INSERT 一起废掉（连记录表若与补插同体也会没）。
  --    所以补插灰条改由 WeQ JS 轮询 weq_recall_log 后用 appendClonedRow 完成（方案 C）。
  SELECT RAISE(IGNORE);
END`;
}

function plannedTriggers(targets: readonly AntiRecallTarget[], allConversations: boolean) {
  return TABLE_SPECS.map((spec) => {
    const ids = allConversations
      ? null
      : targets
          .filter((target) => target.kind === spec.kind && target.id)
          .map((target) => target.id);
    return {
      spec,
      sql: createTriggerSql(spec, ids),
      invalidScope: ids?.some((id) => sqlLiteral(id, spec.filterNumeric) === null) ?? false,
    };
  });
}

function installedTrigger(installed: readonly AntiRecallInstalledTrigger[], spec: TableSpec) {
  return installed.find(({ name }) => name.toLowerCase() === spec.trigger);
}

function triggerMatches(actual: AntiRecallInstalledTrigger, spec: TableSpec, sql: string | null) {
  return actual.table === spec.table && actual.sql === sql;
}

export function compareAntiRecallRules(
  installed: readonly AntiRecallInstalledTrigger[],
  targets: readonly AntiRecallTarget[],
  allConversations: boolean,
): AntiRecallRuleStatus {
  const byKind: AntiRecallRuleStatus['byKind'] = { c2c: 'none', group: 'none', dataline: 'none' };
  for (const { spec, sql, invalidScope } of plannedTriggers(targets, allConversations)) {
    const actual = installedTrigger(installed, spec);
    if (invalidScope) byKind[spec.kind] = 'mismatch';
    else if (sql === null) byKind[spec.kind] = actual ? 'residual' : 'none';
    else if (!actual) byKind[spec.kind] = 'missing';
    else byKind[spec.kind] = triggerMatches(actual, spec, sql) ? 'installed' : 'mismatch';
  }
  const states = Object.values(byKind);
  const missing = states.includes('missing');
  const matched = states.includes('installed');
  const residual = states.includes('residual');
  let state: AntiRecallRuleStatus['state'] = 'none';
  if (states.includes('mismatch') || (residual && (matched || missing))) state = 'mismatch';
  else if (residual) state = 'residual';
  else if (missing) state = matched ? 'partial' : 'missing';
  else if (matched) state = 'installed';
  return { state, byKind };
}

/**
 * Low-level installer for the anti-recall triggers on one account's nt_msg.db.
 *
 * Stateless beyond the wrapped {@link QqDb}: every method reflects the live
 * schema, so it's safe to call {@link reconcile} repeatedly (idempotent).
 */
export class AntiRecallDb {
  private readonly qq: QqDb;

  constructor(
    nt: NtHelperBinding,
    opts: { dbPath: string; key?: string; algo?: DatabaseAlgorithms },
  ) {
    this.qq = new QqDb(nt, { dbPath: opts.dbPath, key: opts.key, algo: opts.algo });
  }

  /** List the anti-recall triggers currently installed. */
  async status(): Promise<AntiRecallInstalledTrigger[]> {
    const names = TABLE_SPECS.map((spec) => spec.trigger);
    const rows = await this.qq.query(
      `SELECT name, tbl_name, sql FROM sqlite_master
        WHERE type = 'trigger' AND name COLLATE NOCASE IN (${names.map(() => '?').join(', ')})
        ORDER BY tbl_name`,
      names,
    );
    return rows.map(([name, table, sql]) => ({
      name: String(name),
      table: String(table),
      sql: String(sql),
    }));
  }

  /**
   * Read the recorded recalls for one conversation, newest-first.
   *
   * The `weq_recall_log` table only exists once the trigger has been installed
   * at least once (see {@link ensureRecallLogSchema}); before that a plain
   * SELECT would fail with "no such table". So we probe `sqlite_master` first
   * and return `[]` when the table is absent — a user who never enabled
   * anti-recall simply has no recalls, not an error.
   *
   * Column order matches the SELECT list; `query` returns positional rows.
   */
  async listRecalls(
    kind: AntiRecallKind | readonly AntiRecallKind[],
    conv: string,
    msgIds?: readonly bigint[],
  ): Promise<RecallLogRow[]> {
    const kinds = [...new Set(typeof kind === 'string' ? [kind] : kind)];
    if (!kinds.length || msgIds?.length === 0) return [];
    if (!(await this.recallLogExists())) return [];
    const kindClause = `table_kind IN (${kinds.map(() => '?').join(',')})`;

    if (msgIds) {
      const ids = [...new Set(msgIds)];
      const result: RecallLogRow[] = [];
      for (let offset = 0; offset < ids.length; offset += 256) {
        const batch = ids.slice(offset, offset + 256);
        const rows = await this.qq.query(
          `SELECT msgid, conv, table_kind, sender_uid, revoke_uid, orig_seq, recall_ts
           FROM ${RECALL_LOG_TABLE} WHERE ${kindClause} AND conv = ?
           AND msgid IN (${batch.map(() => '?').join(',')}) ORDER BY recall_ts DESC`,
          [...kinds, conv, ...batch],
        );
        result.push(...rows.map(mapRecallRow));
      }
      return result.sort((a, b) => b.recallTs - a.recallTs);
    }

    const rows = await this.qq.query(
      `SELECT msgid, conv, table_kind, sender_uid, revoke_uid, orig_seq, recall_ts
        FROM ${RECALL_LOG_TABLE}
        WHERE ${kindClause} AND conv = ?
        ORDER BY recall_ts DESC`,
      [...kinds, conv],
    );
    return rows.map(mapRecallRow);
  }

  /** 先读取可定位的撤回元数据，正文只在选中当前页后读取。 */
  async listRecallRefs(
    kind: AntiRecallKind,
    conv: string,
    limit?: number,
    before?: { time: number; id?: string },
  ) {
    if (!(await this.recallLogExists())) return [];
    const table = TABLE_SPECS.find((spec) => spec.kind === kind)!.table;
    const time = 'COALESCE(r.recall_ts, 0)';
    const id = 'CAST(r.msgid AS TEXT)';
    const rows = await this.qq.query(
      `SELECT ${id}, m."40003", m."40002", m."40020", m."40050", ${time}, r.revoke_uid, r.sender_uid
       FROM ${RECALL_LOG_TABLE} AS r JOIN ${table} AS m ON m."40001" = r.msgid
       WHERE r.conv = ? AND r.table_kind = ?
       ${before ? (before.id === undefined ? `AND ${time} < ?` : `AND (${time}, ${id}) < (?, ?)`) : ''}
       ORDER BY ${time} DESC, ${id} DESC ${limit === undefined ? '' : 'LIMIT ?'}`,
      [
        conv,
        kind,
        ...(before ? [before.time, ...(before.id === undefined ? [] : [before.id])] : []),
        ...(limit === undefined ? [] : [limit]),
      ],
    );
    return rows.map(
      ([
        msgId,
        msgSeq,
        msgRandom,
        senderUid,
        sendTime,
        recallTs,
        revokeUid,
        recalledSenderUid,
      ]) => ({
        msgId: String(msgId),
        msgSeq: String(msgSeq ?? '0'),
        msgRandom: String(msgRandom ?? '0'),
        senderUid: String(senderUid ?? ''),
        sendTime: String(sendTime ?? '0'),
        recall: {
          recallTs: Number(recallTs),
          revokeUid: String(revokeUid ?? ''),
          sameSender: Boolean(revokeUid) && revokeUid === recalledSenderUid,
        },
      }),
    );
  }

  /**
   * Which conversations have recorded recalls, most recently active first —
   * the directory behind the 「撤回记录」集成页. The table only exists once the
   * trigger has been installed at least once, so a user who never enabled
   * anti-recall gets `[]` rather than an error.
   *
   * `conv` may be an empty string for a row whose conversation key could not be
   * read; callers filter those out.
   */
  async recallSummaries(): Promise<RecallConvSummary[]> {
    if (!(await this.recallLogExists())) return [];

    const rows = await this.qq.query(
      `SELECT table_kind, conv, COUNT(*), IFNULL(MAX(recall_ts), 0)
        FROM ${RECALL_LOG_TABLE}
        GROUP BY table_kind, conv
        ORDER BY MAX(recall_ts) DESC`,
    );
    return rows.map((r) => ({
      kind: String(r[0]) as AntiRecallKind,
      conv: String(r[1] ?? ''),
      count: Number(r[2] ?? 0),
      lastTs: Number(r[3] ?? 0),
    }));
  }

  /** True when the trigger-created {@link RECALL_LOG_TABLE} exists yet. */
  private async recallLogExists(): Promise<boolean> {
    const rows = await this.qq.query(
      `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`,
      [RECALL_LOG_TABLE],
    );
    return rows.length > 0;
  }

  /** 记录启动时最后一秒已存在的 ID，同一秒迟到的较小消息 ID 仍可被发现。 */
  async latestRecallBaseline(): Promise<RecallBaseline> {
    if (!(await this.recallLogExists())) return { recallTs: 0, seen: new Set() };
    const rows = await this.qq.query(
      `SELECT recall_ts, msgid FROM ${RECALL_LOG_TABLE}
       WHERE recall_ts = (SELECT MAX(recall_ts) FROM ${RECALL_LOG_TABLE})`,
    );
    return {
      recallTs: Number(rows[0]?.[0] ?? 0),
      seen: new Set(rows.map(([, msgId]) => String(toBigIntMsgId(msgId)))),
    };
  }

  /** 按撤回时间分页。原消息 ID 只用于同秒内的精确排序。 */
  async listRecallsSince({ recallTs, msgId }: RecallCursor, limit = 200): Promise<RecallLogRow[]> {
    if (!(await this.recallLogExists())) return [];
    const rows = await this.qq.query(
      `SELECT msgid, conv, table_kind, sender_uid, revoke_uid, orig_seq, recall_ts
        FROM ${RECALL_LOG_TABLE}
        WHERE ${msgId === undefined ? 'recall_ts >= ?' : '(recall_ts, msgid) > (?, ?)'}
        ORDER BY recall_ts, msgid
        LIMIT ?`,
      msgId === undefined ? [recallTs, BigInt(limit)] : [recallTs, msgId, BigInt(limit)],
    );
    return rows.map(mapRecallRow);
  }

  /**
   * Reconcile the installed triggers to exactly protect `targets`:
   *   • `allConversations = true` → every table's trigger is ensured with
   *     no session filter (永久全选：不做会话筛选), regardless of `targets`.
   *   • a table with ≥1 selected conversation → its trigger matches the current
   *     list; only a differing rule is replaced;
   *   • a table with no selection → its trigger is dropped.
   * Passing `[]` with `allConversations = false` therefore uninstalls
   * everything (same as {@link uninstall}).
   *
   * Each statement runs on its own write (QqDb.write drops the lock after each),
   * so a mid-way failure leaves a consistent, inspectable state.
   */
  async reconcile(
    targets: readonly AntiRecallTarget[],
    allConversations = false,
    beforeChange?: () => void,
    verifyInstalled?: (installed: readonly AntiRecallInstalledTrigger[]) => void,
  ): Promise<{ changed: boolean; installed: AntiRecallInstalledTrigger[] }> {
    const planned = plannedTriggers(targets, allConversations);
    const installed = await this.status();
    verifyInstalled?.(installed);
    if (planned.some(({ sql }) => sql !== null)) await this.ensureRecallLogSchema();

    let changed = false;
    for (const { spec, sql } of planned) {
      const actual = installedTrigger(installed, spec);
      if (actual ? triggerMatches(actual, spec, sql) : sql === null) continue;
      if (!changed) beforeChange?.();
      if (actual) await this.qq.write(`DROP TRIGGER IF EXISTS ${spec.trigger}`);
      if (sql) await this.qq.write(sql);
      changed = true;
    }
    return { changed, installed: changed ? await this.status() : installed };
  }

  /**
   * 确保记录表存在**且结构最新**。
   *
   * 陷阱：`CREATE TABLE IF NOT EXISTS` 对一张**已存在但结构陈旧**的表是无操作 ——
   * 早期版本建的 weq_recall_log 可能缺 `graytip_done` 等列，直接用会让 trigger 的
   * INSERT 因列不存在而失败（在 QQ 撤回时静默炸）。所以这里先探列：缺任一必需列就
   * DROP 重建。记录表是我们自己的增量辅助数据，重建丢历史无伤（撤回记录本就是往后
   * 累积的），换取 schema 一定正确。
   */
  private async ensureRecallLogSchema(): Promise<void> {
    const required = [
      'msgid',
      'conv',
      'table_kind',
      'sender_uid',
      'revoke_uid',
      'orig_seq',
      'recall_ts',
      'orig_body',
      'graytip_done',
    ];
    const info = await this.qq.query(`PRAGMA table_info("${RECALL_LOG_TABLE}")`);
    if (info.length > 0) {
      const have = new Set(info.map((r) => String(r[1])));
      const missing = required.some((c) => !have.has(c));
      if (missing) {
        await this.qq.write(`DROP TABLE IF EXISTS ${RECALL_LOG_TABLE}`);
      }
    }
    await this.qq.write(RECALL_LOG_DDL);
    await this.qq.write(
      `CREATE INDEX IF NOT EXISTS weq_recall_by_time ON ${RECALL_LOG_TABLE}(recall_ts)`,
    );
    await this.qq.write(
      `CREATE INDEX IF NOT EXISTS ${RECALL_UNREAD_INDEX}
       ON ${RECALL_LOG_TABLE}(table_kind, conv, orig_seq)`,
    );
  }

  /** Drop all three anti-recall triggers, whatever the current selection. */
  async uninstall(): Promise<void> {
    for (const spec of TABLE_SPECS) {
      await this.qq.write(`DROP TRIGGER IF EXISTS ${spec.trigger}`);
    }
  }

  /** Drop the cached native connection. Call on account switch / shutdown. */
  close(): void {
    this.qq.close();
  }
}
