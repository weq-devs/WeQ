/**
 * `profile_info_v6` — Detailed user profiles.
 *
 * 完整 44 列的语义/填充率/未解列见
 * `docs/database/profile_info/profile-info-v6.md`。下面只列 WeQ 实际读取的列。
 *
 * Column map:
 *   1000   uid             (TEXT)
 *   1001   qid             (TEXT)
 *   1002   uin             (INTEGER)
 *   20002  nick            (TEXT)
 *   20004  avatarUrl       (TEXT)
 *   20006  birthYear       (INTEGER)
 *   20007  birthMonth      (INTEGER)
 *   20008  birthDay        (INTEGER)
 *   20009  remark          (TEXT)
 *   20011  signature       (TEXT)
 *   20014  gender          (INTEGER; 1=男 2=女 0=未知 255=保密)
 *   20057  customStatus    (BLOB/Protobuf)
 *   20070  intimacy        (INTEGER)
 *   20072  extRelation     (BLOB/Protobuf)
 *   21000  extInfo         (BLOB/Protobuf; 最大列, 七个 2200x 分块)
 *   24103  age             (INTEGER)
 *   24104  sigUpdateTime   (INTEGER)
 *
 * 注意这张表是**缓存不是名册**：本机 52243 行里好友只有 195 个，其余全是群里见过的
 * 陌生人。判定好友必须查 `buddy_list`，`20072` 非空并不等价于好友。
 */

import { ProtoMsg } from '@weq/codec';
import { GroupRelationBody } from '@weq/codec/proto/profile/20072';
import { CustomStatusBody } from '@weq/codec/proto/profile/20057';
import { ProfileExtBody } from '@weq/codec/proto/profile/21000';
import type { DatabaseAlgorithms, NtHelperBinding, SqlRow, SqlValue } from '@weq/native';
import { QqDb } from '../qq_db';
import type { ProfileTableSchema } from './profile_table';

const relationCodec = new ProtoMsg(GroupRelationBody);
const statusCodec = new ProtoMsg(CustomStatusBody);
const extCodec = new ProtoMsg(ProfileExtBody);

export interface ExtensionRelation {
  preselectedIds: number[];
  displayId?: number;
}

export interface CustomStatus {
  id?: number;
  desc?: string;
}

/** 好友互动标识(pat/spray/friend_tree…)。 */
export interface InteractMark {
  /** 类型名(pat/spray/friend_tree/fire/…)。 */
  type?: string;
  /** 互动标识种类ID(按类型固定, 非用户等级)。 */
  markId?: number;
  /** 小图标 URL。 */
  iconUrl?: string;
}

/** 单项 VIP/特权。 */
export interface Privilege {
  /** 特权业务ID(超会=1, 音乐SVIP=103, 情侣=119…)。 */
  bizId?: number;
  /** 等级(与图标 big_light_N 一致)。 */
  level?: number;
  /** 是否已开通。 */
  opened: boolean;
  /** 图标 URL(gray_N=灰/未开, big_light_N=亮/已开)。 */
  iconUrl?: string;
  /** 跳转 URL。 */
  jumpUrl?: string;
}

/** QQ空间相册照片(含多尺寸完整 URL)。 */
export interface AlbumPhoto {
  /** 照片 hash。 */
  photoId?: string;
  /** 时间(秒)。 */
  time?: number;
  /** 尺寸→URL(1=原图,2=640,3=160,4=100)。 */
  urls: Array<{ size?: number; url?: string }>;
}

/** 21000 列解出的资料扩展信息。 */
export interface ProfileExtInfo {
  /** QQ 好友资料缓存的实际免打扰值；undefined 表示字段缺失或未识别，不证明远端状态。 */
  friendDisturb?: boolean;
  /** 企点主号或员工标记命中；不根据 QQ 号段或昵称推断。 */
  isEnterprise?: boolean;
  interactMarks: InteractMark[];
  privileges: Privilege[];
  /** 教育经历/学校。 */
  school?: string;
  /** 学历。 */
  degree?: string;
  /** 国家。 */
  country?: string;
  /** 省份。 */
  province?: string;
  /** 城市。 */
  city?: string;
  /** 星座(1..12 = 水瓶→摩羯)。 */
  constellation?: number;
  /** 生肖(1..12 = 鼠→猪)。 */
  zodiac?: number;
  /** 血型(0/缺省=未填)。 */
  bloodType?: number;
  /** 职业(0/缺省=未填)。 */
  occupation?: number;
  /** 兴趣标签。 */
  interests: string[];
  /** QQ空间相册。 */
  album: AlbumPhoto[];
  /**
   * 机器人类型（1 = 第三方机器人，2 = QQ 官方 AI 小Q）。只有机器人的资料里有
   * 这一块（见 `21000.ts` 的 `BotMarkWire`），但**很多机器人至今没被回写**，
   * 所以不能单靠它判定 —— 见 `BOT_UIN_RANGES` 的号段兜底。
   */
  botType?: number;
}

export interface UserProfile {
  uid: string;
  qid: string;
  uin: bigint;
  nick: string;
  avatarUrl: string;
  birthYear: number;
  birthMonth: number;
  birthDay: number;
  remark: string;
  signature: string;
  intimacy: number;
  age: number;
  sigUpdateTime: number;
  isFriend: boolean;
  /** 缺少好友名册的旧备份为 false；不能把未知当成非好友。 */
  friendshipKnown?: boolean;
  gender: number; // 1: male, 2: female, 0: unknown
  customStatus?: CustomStatus;
  extRelation?: ExtensionRelation;
  /** 21000 列 —— VIP/特权、互动标识、教育、所在地、兴趣、相册。 */
  extInfo?: ProfileExtInfo;
  /** 是否机器人（`extInfo.botType` 存在，或 uin 落在机器人号段内）。 */
  isBot: boolean;
}

/** One friend-search hit (buddy_list joined with profile_info_v6). */
export interface FriendSearchHit {
  uid: string;
  uin: string;
  nick: string;
  remark: string;
  avatarUrl: string | null;
}

export interface CachedContactSearchHit extends FriendSearchHit {
  isFriend: boolean;
}

export interface ProfileInfoDbOptions {
  dbPath: string;
  key?: string;
  /** Database algorithms (omit for plain decrypted). */
  algo?: DatabaseAlgorithms;
  /** 静态旧备份使用已探测的资料表；在线账号保留默认 v6。 */
  schema?: ProfileTableSchema;
}

const PROFILE_COLUMN_IDS = [
  '1000',
  '1001',
  '1002',
  '20002',
  '20004',
  '20006',
  '20007',
  '20008',
  '20009',
  '20011',
  '20014',
  '20057',
  '20070',
  '20072',
  '24103',
  '24104',
  '21000',
];
const SELECT_COLUMNS = PROFILE_COLUMN_IDS.map((id) => `"${id}"`).join(',');

/**
 * QQ 机器人专属的 uin 号段（闭区间，两端含）。
 *
 * 21000 里的 `botMark`（见 `21000.ts` 的 `BotMarkWire`）只在**客户端拉过并回写过**
 * 某个机器人资料时才落库，很多真机器人（DKbot / 小冰 / 麦麦子MaiBot…）的 `21000`
 * 至今是 NULL —— 光靠 botMark 会漏判。这些号段是 QQ 官方分配给机器人的固定区间，
 * 拿它当**兜底**判据：只多认不漏认（现有 botMark 命中项全部落在号段内）。
 *
 * 注意这是**静态**名单，QQ 新增/回收号段时需要同步维护。
 */
const BOT_UIN_RANGES: ReadonlyArray<readonly [bigint, bigint]> = [
  [3328144510n, 3328144510n],
  [2854196301n, 2854216399n],
  [66600000n, 66600000n],
  [3889000000n, 3889999999n],
  [4010000000n, 4019999999n],
];

/** 按 uin 号段判断是否机器人（兜底；botMark 缺失时的补充判据）。 */
function isBotUin(uin: bigint): boolean {
  for (const [min, max] of BOT_UIN_RANGES) {
    if (uin >= min && uin <= max) return true;
  }
  return false;
}

/** `botUids` 里号段预筛的 SQL 片段：`"1002"` 落在任一机器人区间内。 */
const BOT_UIN_RANGE_SQL = BOT_UIN_RANGES.map(([min, max]) =>
  min === max ? `"1002" = ${min}` : `"1002" BETWEEN ${min} AND ${max}`,
).join(' OR ');

export class ProfileInfoDb {
  get dbPath(): string {
    return this.qq.dbPath;
  }

  private readonly qq: QqDb;
  private readonly table: string;
  private readonly columns?: ReadonlySet<string>;
  private readonly selectColumns: string;

  constructor(nt: NtHelperBinding, opts: ProfileInfoDbOptions) {
    this.qq = new QqDb(nt, { dbPath: opts.dbPath, key: opts.key, algo: opts.algo });
    this.table = opts.schema?.table ?? 'profile_info_v6';
    if (!/^profile_info_v\d+$/.test(this.table)) throw new Error('不支持的 QQ 资料表名');
    this.columns = opts.schema?.columns;
    this.selectColumns = this.columns
      ? PROFILE_COLUMN_IDS.map((id) => this.column(id)).join(',')
      : SELECT_COLUMNS;
  }

  private column(id: string, alias?: string): string {
    return this.columns && !this.columns.has(id) ? 'NULL' : `${alias ? `${alias}.` : ''}"${id}"`;
  }

  private async profileColumns(): Promise<string> {
    const columns = await this.qq.tableColumns('buddy_list');
    const friendship = columns.has('1000')
      ? `EXISTS(SELECT 1 FROM buddy_list b WHERE b."1000" = ${this.table}."1000")`
      : 'NULL';
    return `${this.selectColumns},${friendship}`;
  }

  /**
   * Get profile by UID.
   */
  async getProfile(uid: string): Promise<UserProfile | null> {
    const rows = await this.qq.query(
      `SELECT ${await this.profileColumns()} FROM ${this.table} WHERE "1000" = ? LIMIT 1`,
      [uid],
    );
    if (rows.length === 0) return null;
    return rowToProfile(rows[0]!);
  }

  /**
   * Get profile by UIN.
   */
  async getProfileByUin(uin: bigint): Promise<UserProfile | null> {
    const rows = await this.qq.query(
      `SELECT ${await this.profileColumns()} FROM ${this.table} WHERE "1002" = ? LIMIT 1`,
      [uin],
    );
    if (rows.length === 0) return null;
    return rowToProfile(rows[0]!);
  }

  /**
   * Batch-resolve nicknames by uid in one query. Returns a uid→nick map for the
   * uids that have a cached profile (missing/empty ones are simply absent).
   * Only reads uid + nick — cheap enough to call per search result set.
   */
  async nicksByUids(uids: string[]): Promise<Record<string, string>> {
    const unique = [...new Set(uids.filter((uid) => uid))];
    if (unique.length === 0) return {};
    const placeholders = unique.map(() => '?').join(',');
    const rows = await this.qq.query(
      `SELECT "1000","20002" FROM ${this.table} WHERE "1000" IN (${placeholders})`,
      unique,
    );
    const out: Record<string, string> = {};
    for (const row of rows) {
      const uid = String(row[0] ?? '');
      const nick = String(row[1] ?? '');
      if (uid && nick) out[uid] = nick;
    }
    return out;
  }

  /** 只读取空间缺少的昵称列，并把所有号码交给同一次资料库读取。 */
  async nicksByUins(uins: readonly bigint[]): Promise<Record<string, string>> {
    const unique = [...new Set(uins.filter((uin) => uin > 0n && BigInt.asIntN(64, uin) === uin))];
    if (!unique.length) return {};
    const placeholders = unique.map(() => '?').join(',');
    const rows = await this.qq.query(
      `SELECT "1002","20002" FROM ${this.table} WHERE "1002" IN (${placeholders})`,
      unique,
    );
    const out: Record<string, string> = {};
    for (const [uin, value] of rows) {
      const nick = String(value ?? '').trim();
      if (nick && uin != null) out[String(uin)] ??= nick;
    }
    return out;
  }

  /** 群成员排序热路径只读取昵称和备注。 */
  async memberNamesByUids(uids: readonly string[]) {
    if (!uids.length) return [];
    const selected = ['1000', '20002', '20009'].map((id) => this.column(id)).join(',');
    const rows = await this.qq.query(
      `SELECT ${selected} FROM ${this.table} WHERE "1000" IN (${uids.map(() => '?').join(',')})`,
      [...uids],
    );
    return rows.map(([uid, nick, remark]) => ({
      uid: String(uid ?? ''),
      nick: String(nick ?? ''),
      remark: String(remark ?? ''),
    }));
  }

  /**
   * Batch-resolve full profiles by uid in one query. Returns the profiles for
   * the uids that have a cached row (missing ones are simply absent — no null
   * placeholders). Lets the renderer fill many buddy / notify profiles without
   * issuing one query per uid.
   */
  async profilesByUids(uids: string[]): Promise<UserProfile[]> {
    const unique = [...new Set(uids.filter((uid) => uid))];
    if (unique.length === 0) return [];
    const placeholders = unique.map(() => '?').join(',');
    const rows = await this.qq.query(
      `SELECT ${await this.profileColumns()} FROM ${this.table} WHERE "1000" IN (${placeholders})`,
      unique,
    );
    return rows.map(rowToProfile);
  }

  /**
   * Search FRIENDS by uin or nickname. The friend set is `buddy_list` (small),
   * so we join it to `profile_info_v6` on the uid PRIMARY KEY instead of
   * scanning the whole 50k-row profile cache — the JOIN is indexed and only the
   * friend rows are scanned. uin is matched as a substring of the numeric
   * column; nick with a LIKE substring match.
   */
  async searchFriends(
    keyword: string,
    limit = 20,
    offset = 0,
  ): Promise<{ items: FriendSearchHit[]; total: number }> {
    const needle = keyword.trim();
    if (!needle) return { items: [], total: 0 };
    const like = `%${escapeLike(needle)}%`;
    const where = `CAST(b."1002" AS TEXT) LIKE ? ESCAPE '\\' OR p."20002" LIKE ? ESCAPE '\\'`;
    const [countRows, rows] = await Promise.all([
      this.qq.query(
        `SELECT COUNT(*) FROM buddy_list b
         LEFT JOIN ${this.table} p ON b."1000" = p."1000"
         WHERE ${where}`,
        [like, like],
      ),
      this.qq.query(
        `SELECT b."1000", b."1002", p."20002", ${this.column('20009', 'p')}, ${this.column('20004', 'p')}
         FROM buddy_list b
         LEFT JOIN ${this.table} p ON b."1000" = p."1000"
         WHERE ${where}
         ORDER BY CASE
           WHEN CAST(b."1002" AS TEXT) = ? OR p."20002" = ? COLLATE NOCASE THEN 0
           WHEN CAST(b."1002" AS TEXT) LIKE ? ESCAPE '\\' OR p."20002" LIKE ? ESCAPE '\\' THEN 1
           ELSE 2 END, b."1000" ASC
         LIMIT ? OFFSET ?`,
        [
          like,
          like,
          needle,
          needle,
          `${escapeLike(needle)}%`,
          `${escapeLike(needle)}%`,
          BigInt(limit),
          BigInt(offset),
        ],
      ),
    ]);
    return {
      items: rows.map(rowToFriendSearchHit),
      total: Number(countRows[0]?.[0] ?? 0),
    };
  }

  /** 选择器的拼音候选只查通讯录好友，避免读取其他人留在资料库里的历史资料。 */
  async listFriendNameCandidates(limit: number): Promise<FriendSearchHit[]> {
    const rows = await this.qq.query(
      `SELECT b."1000", b."1002", p."20002", ${this.column('20009', 'p')}, ${this.column('20004', 'p')}
       FROM buddy_list b LEFT JOIN ${this.table} p ON b."1000" = p."1000"
       ORDER BY b."1000" LIMIT ?`,
      [BigInt(limit)],
    );
    return rows.map(rowToFriendSearchHit);
  }

  /** 搜索通讯录与全部本地资料缓存；缓存存在不证明仍是好友或曾经是好友。 */
  async searchContacts(
    keyword: string,
    includePinyinCandidates = false,
  ): Promise<CachedContactSearchHit[]> {
    const needle = keyword.trim();
    if (!needle) return [];
    const like = `%${escapeLike(needle)}%`;
    const rows = await this.qq.query(
      `WITH people AS (
        SELECT p."1000" AS uid, COALESCE(NULLIF(${this.column('1002', 'p')}, 0), b."1002") AS uin,
          p."20002" AS nick, ${this.column('20009', 'p')} AS remark,
          ${this.column('20004', 'p')} AS avatar, b."1000" IS NOT NULL AS friend
        FROM ${this.table} p LEFT JOIN buddy_list b ON b."1000" = p."1000"
        UNION ALL
        SELECT b."1000", b."1002", '', '', NULL, 1 FROM buddy_list b
        WHERE NOT EXISTS (SELECT 1 FROM ${this.table} p WHERE p."1000" = b."1000")
      ) SELECT uid, uin, nick, remark, avatar, friend FROM people
      WHERE uid LIKE ? ESCAPE '\\' OR CAST(uin AS TEXT) LIKE ? ESCAPE '\\'
        OR nick LIKE ? ESCAPE '\\' OR remark LIKE ? ESCAPE '\\'
        ${includePinyinCandidates ? "OR (friend AND (nick <> '' OR remark <> ''))" : ''}
      ORDER BY uid, uin`,
      [like, like, like, like],
    );
    return rows.map((row) => ({
      uid: String(row[0] ?? ''),
      uin: String(row[1] ?? ''),
      nick: String(row[2] ?? ''),
      remark: String(row[3] ?? ''),
      avatarUrl: String(row[4] ?? '') || null,
      isFriend: Number(row[5]) === 1,
    }));
  }

  /**
   * List ALL friends (the authoritative buddy_list) joined with their profile
   * intimacy, ordered 亲密度高→低. Single paginated query backing the "好友亲密度
   * 排行" lightbox (infinite-scroll). buddy_list and profile_info_v6 share one
   * db file, so this is a plain JOIN — every friend is included, even those with
   * 0/unknown intimacy (COALESCE sorts them to the bottom). Tie-break by uid so
   * pagination stays stable when many friends share intimacy 0.
   */
  async listFriendsByIntimacy(
    limit = 100,
    offset = 0,
  ): Promise<Array<{ uid: string; uin: string; nick: string; remark: string; intimacy: number }>> {
    const rows = await this.qq.query(
      `SELECT b."1000", b."1002", p."20002", ${this.column('20009', 'p')}, ${this.column('20070', 'p')}
       FROM buddy_list b
       LEFT JOIN ${this.table} p ON b."1000" = p."1000"
       ORDER BY COALESCE(${this.column('20070', 'p')}, 0) DESC, b."1000" ASC
       LIMIT ? OFFSET ?`,
      [limit, offset],
    );
    return rows.map((row) => ({
      uid: String(row[0] ?? ''),
      uin: row[1] === null || row[1] === undefined ? '' : String(row[1]),
      nick: String(row[2] ?? ''),
      remark: String(row[3] ?? ''),
      intimacy: Number(row[4] ?? 0),
    }));
  }

  /**
   * The uids of every bot this account has ever cached a profile for.
   *
   * Two cheap prefilters, OR-ed together:
   *  - `instr("21000", x'E29A0E')` — `x'E29A0E'` is the wire key of tag 29100
   *    (29100<<3 | 2), so SQLite only has to decode the handful of 21000 blobs
   *    that contain those bytes (on a 52k-row table that's ~25 ms versus
   *    decoding every blob);
   *  - `"1002"` in a known bot uin range — hits `profile_info_v6_idx1002` and
   *    catches bots whose 21000 has no botMark yet (see `BOT_UIN_RANGES`).
   * Callers cache the result per account and use it to mark bots in member /
   * contact / conversation lists.
   */
  async botUids(): Promise<Set<string>> {
    const rows = await this.qq.query(
      `SELECT "1000","1002",${this.column('21000')} FROM ${this.table}
       WHERE instr(${this.column('21000')}, x'E29A0E') > 0 OR ${BOT_UIN_RANGE_SQL}`,
    );
    const out = new Set<string>();
    for (const row of rows) {
      const uid = String(row[0] ?? '');
      if (!uid) continue;
      // A uin in a bot range is conclusive on its own; otherwise instr can
      // match the same bytes inside an unrelated field, so confirm by actually
      // decoding — the marker must survive the real parse.
      if (isBotUin(toBigint(row[1])) || parseExtInfo(row[2])?.botType !== undefined) {
        out.add(uid);
      }
    }
    return out;
  }

  /**
   * List all cached profiles.
   */
  async listProfiles(limit = 100, offset = 0): Promise<UserProfile[]> {
    const rows = await this.qq.query(
      `SELECT ${await this.profileColumns()} FROM ${this.table} LIMIT ? OFFSET ?`,
      [limit, offset],
    );
    return rows.map(rowToProfile);
  }

  /**
   * uid for one QQ number, read from `profile_info_v6`.
   *
   * **The only reliable local source for one's own uid**: the account's own row
   * is never in `nt_uid_mapping_table` (that table lists peers you have
   * interacted with, not the owner), so `uidMap.uidByUin(selfUin)` can never
   * find it. See `AccountSession.selfUid`.
   *
   * One uin can have several rows — QQ keeps superseded uids around with a NULL
   * nick / NULL `20003`. Prefer the live one: non-empty nick first, then newest
   * `20003`. The ORDER BY matters; a bare `LIMIT 1` picks arbitrarily.
   */
  async getUidByUin(uin: bigint): Promise<string> {
    const rows = await this.qq.query(
      `SELECT "1000" FROM ${this.table}
       WHERE "1002" = ? AND "1000" IS NOT NULL AND "1000" <> ''
       ORDER BY ("20002" IS NULL OR "20002" = '') ASC, ${this.column('20003')} DESC
       LIMIT 1`,
      [uin],
    );
    return String(rows[0]?.[0] ?? '');
  }

  close(): void {
    this.qq.close();
  }
}

function rowToProfile(row: SqlRow): UserProfile {
  const genderRaw = row[10];
  const statusBlob = row[11];
  const intimacyRaw = row[12];
  const relationBlob = row[13];
  const ageRaw = row[14];
  const sigUpdateTimeRaw = row[15];

  const friendshipKnown = row[17] !== null && row[17] !== undefined;
  const isFriend = friendshipKnown && Number(row[17]) === 1;

  let gender = 0;
  const genderNum = genderRaw !== null && genderRaw !== undefined ? Number(genderRaw) : 0;
  if (genderNum === 1 || genderNum === 2) {
    gender = genderNum;
  }

  let customStatus: CustomStatus | undefined;
  if (statusBlob instanceof Uint8Array) {
    try {
      const decoded = statusCodec.decode(statusBlob);
      if (decoded.status) {
        customStatus = {
          id: decoded.status.id,
          desc: decoded.status.desc,
        };
      }
    } catch {}
  }

  let extRelation: ExtensionRelation | undefined;
  if (relationBlob instanceof Uint8Array) {
    try {
      const decoded = relationCodec.decode(relationBlob);
      if (decoded.relation) {
        extRelation = {
          preselectedIds: decoded.relation.preselectedIds ?? [],
          displayId: decoded.relation.displayId,
        };
      }
    } catch {}
  }

  const extInfo = parseExtInfo(row[16]);

  return {
    uid: String(row[0] ?? ''),
    qid: String(row[1] ?? ''),
    uin: toBigint(row[2]),
    nick: String(row[3] ?? ''),
    avatarUrl: String(row[4] ?? ''),
    birthYear: Number(row[5] ?? 0),
    birthMonth: Number(row[6] ?? 0),
    birthDay: Number(row[7] ?? 0),
    remark: String(row[8] ?? ''),
    signature: String(row[9] ?? ''),
    gender,
    intimacy: Number(intimacyRaw ?? 0),
    age: Number(ageRaw ?? 0),
    sigUpdateTime: Number(sigUpdateTimeRaw ?? 0),
    isFriend,
    friendshipKnown,
    customStatus,
    extRelation,
    extInfo,
    // botMark (21000) is authoritative but often not backfilled yet, so fall
    // back to the bot uin ranges — same superset rule as `botUids()`.
    isBot: extInfo?.botType !== undefined || isBotUin(toBigint(row[2])),
  };
}

/** 解析 21000 列 → 结构化扩展信息(全空则返回 undefined)。 */
function parseExtInfo(blob: SqlValue | undefined): ProfileExtInfo | undefined {
  if (!(blob instanceof Uint8Array)) return undefined;
  let ext: ReturnType<typeof extCodec.decode>['ext'];
  try {
    ext = extCodec.decode(blob).ext;
  } catch {
    return undefined;
  }
  if (!ext) return undefined;

  const interactMarks: InteractMark[] = (ext.interactMarks?.marks ?? []).map((m) => ({
    type: m.type,
    markId: m.markId,
    iconUrl: m.smallIcon,
  }));

  const container = ext.privilege?.container;
  const privileges: Privilege[] = [
    ...(container?.opened ?? []).map((p) => toPrivilege(p, true)),
    ...(container?.unopened ?? []).map((p) => toPrivilege(p, false)),
  ];

  const interests = ext.extInfo?.interests?.tags ?? [];

  const album: AlbumPhoto[] = (ext.album?.container?.photos ?? []).map((ph) => ({
    photoId: ph.photoId,
    time: ph.time,
    urls: (ph.sizes ?? []).map((s) => ({ size: s.size, url: s.url })),
  }));

  const info: ProfileExtInfo = {
    isEnterprise:
      [
        ext.buddySettings?.qidianMasterFlag,
        ext.buddySettings?.qidianCrewFlag,
        ext.buddySettings?.qidianCrewFlag2,
      ].some((value) => (value ?? 0) > 0) || undefined,
    friendDisturb:
      ext.buddySettings?.messageDisturb === 1
        ? true
        : ext.buddySettings?.messageDisturb === 0
          ? false
          : undefined,
    interactMarks,
    privileges,
    school: ext.extInfo?.school || undefined,
    degree: ext.extInfo?.degree || undefined,
    country: ext.extInfo?.country || undefined,
    province: ext.extInfo?.province || undefined,
    city: ext.extInfo?.city || undefined,
    constellation: ext.extInfo?.constellation || undefined,
    zodiac: ext.extInfo?.zodiac || undefined,
    bloodType: ext.extInfo?.bloodType || undefined,
    occupation: ext.extInfo?.occupation || undefined,
    interests,
    album,
    botType: ext.miscFlags?.botMark ? (ext.miscFlags.botMark.botType ?? 1) : undefined,
  };

  // 全空则不占位
  const empty =
    !info.isEnterprise &&
    info.friendDisturb === undefined &&
    interactMarks.length === 0 &&
    privileges.length === 0 &&
    !info.school &&
    !info.degree &&
    !info.country &&
    !info.province &&
    !info.city &&
    !info.constellation &&
    !info.zodiac &&
    !info.bloodType &&
    !info.occupation &&
    interests.length === 0 &&
    album.length === 0 &&
    info.botType === undefined;
  return empty ? undefined : info;
}

function toPrivilege(
  p: { bizId?: number; level?: number; iconUrl?: string; iconUrlAlt?: string; jumpUrl?: string },
  opened: boolean,
): Privilege {
  return {
    bizId: p.bizId,
    level: p.level,
    opened,
    iconUrl: p.iconUrl || p.iconUrlAlt || undefined,
    jumpUrl: p.jumpUrl,
  };
}

function toBigint(v: SqlValue | undefined): bigint {
  if (v === undefined || v === null) return 0n;
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(v);
  if (typeof v === 'string' && v !== '') return BigInt(v);
  return 0n;
}

function rowToFriendSearchHit(row: SqlRow): FriendSearchHit {
  return {
    uid: String(row[0] ?? ''),
    uin: String(row[1] ?? ''),
    nick: String(row[2] ?? ''),
    remark: String(row[3] ?? ''),
    avatarUrl: String(row[4] ?? '') || null,
  };
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (m) => `\\${m}`);
}
