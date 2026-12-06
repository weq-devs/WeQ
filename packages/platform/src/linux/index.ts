/**
 * Linux Platform implementation. Composes the pure path helpers + native
 * bundle into one object.
 *
 * Two seams differ from win32:
 *
 *   1. `getOverrideRoot` — a user-picked QQ data dir (same idea as win32's
 *      Tencent Files override). Read fresh per call; when it points at an
 *      existing dir it wins over the hard-coded `~/.config/QQ`.
 *
 *   2. `getUidForUin` — the account path helpers derive the on-disk account
 *      directory from the string `uid` (the folder is `nt_qq_<hash>` where
 *      `hash = md5(md5(uid) + "nt_kernel")`), but the `Platform` interface is
 *      keyed by numeric `uin`. This callback maps one to the other; the app
 *      wires it to read `uid` out of the saved account config. Returns null
 *      when the uid isn't known yet — path helpers then return null, exactly
 *      as they would for a missing directory.
 */

import type { NativeBundle, QqRuntimeModules } from '@weq/native';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Platform } from '../types';
import { weqAppDataRoot } from '../app_data_root';
import { readLauncherCount, readQqVersion } from '../qq_meta';
import {
  candidateQqRoots,
  pickQqRoot,
  findAccountDir,
  findBuddyMsgFtsDb,
  findGroupMsgFtsDb,
  findEmojiResourceDir,
  findJiebaDictDir,
  findLoginDb,
  findNtDbDir,
  findNtDataDir,
  findNtMsgDb,
  findGroupInfoDb,
  findProfileInfoDb,
  findMiscDb,
  findMarketFaceDir,
  findEmojiRecvDir,
  findPersonalEmojiDir,
  findEmojiRelatedDir,
  findPicDir,
  findPttDir,
  findVideoDir,
  findFileDir,
  findQqExe,
  findQqWrapperNode,
  findQqMajorNode,
} from './paths';

/**
 * Build a Linux Platform.
 *
 * `getOverrideRoot` — lazily-read user override for the QQ data root.
 * `getUidForUin` — resolve an account's string uid from its numeric uin
 *   (backed by the saved account config). Defaults to "unknown" so callers
 *   that don't need per-account paths can omit it.
 */
export function createLinuxPlatform(
  native: NativeBundle,
  getOverrideRoot: () => string | null = () => null,
  getUidForUin: (uin: string) => string | null = () => null,
): Platform {
  const override = (): string | null => {
    const o = getOverrideRoot();
    return o && existsSync(o) ? o : null;
  };
  // Resolve uin→uid at call time; empty string ⇒ path helpers short-circuit
  // to null (no dir can be derived), matching a "not found on disk" outcome.
  const uid = (uin: string): string => getUidForUin(uin) ?? '';

  const home = undefined; // let the helpers default to os.homedir()

  // QQ hot-updates land in `<qqDataRoot>/versions/<ver>/` and the running
  // process maps them from there, while `/opt/QQ/resources/app` keeps the
  // install it shipped with. Every native image must come from the SAME build:
  // a mixed pair yields a valid-looking signature with the wrong appid and the
  // server rejects every OIDB call with `-10003`.
  const runtimeModules = new Map<number, { expires: number; paths: QqRuntimeModules }>();
  const modulesForPid = (pid: number): QqRuntimeModules => {
    const cached = runtimeModules.get(pid);
    if (cached && cached.expires > performance.now()) return cached.paths;
    const resolve = native.ntHelper.resolveQqRuntimeModules;
    const paths = typeof resolve === 'function' ? resolve(pid) : null;
    if (!paths) throw new Error('无法确认运行中 QQ 的原生模块版本，请稍后重试。');
    if (runtimeModules.size >= 64) runtimeModules.clear();
    runtimeModules.set(pid, { expires: performance.now() + 5000, paths });
    return paths;
  };
  /** A hot update is present but the process mapping could not be confirmed. */
  const hotUpdateVersionDir = (): string | null => {
    const root = pickQqRoot(home, override());
    if (!root) return null;
    try {
      const config = JSON.parse(readFileSync(join(root, 'versions', 'config.json'), 'utf-8')) as {
        curVersion?: unknown;
        baseVersion?: unknown;
      };
      const cur = config.curVersion;
      if (typeof cur !== 'string' || !cur || cur === config.baseVersion) return null;
      const dir = join(root, 'versions', cur);
      return existsSync(dir) ? dir : null;
    } catch {
      return null;
    }
  };

  // The account's database must be held by QQ itself.
  const probeQqPid = (uin: string): number | null => {
    const dbPath = findNtMsgDb(uid(uin), home, override());
    if (!dbPath) throw new Error('找不到该账号的 QQ 消息数据库');
    const probe = native.ntHelper.probeDbLock(dbPath);
    if (!probe.success) throw new Error(probe.msg || '无法检查 QQ 消息数据库的占用状态');
    return probe.holders.find((holder) => isQqProcessName(holder.name))?.pid ?? null;
  };

  const resolveQqPid = (uin: string): number | null => {
    try {
      return probeQqPid(uin);
    } catch {
      return null;
    }
  };

  return {
    kind: 'linux',
    native,
    appDataRoot: () => weqAppDataRoot('linux'),
    tencentFilesRoots: () => candidateQqRoots(home, override()),
    loginDbPath: () => findLoginDb(home, override()),
    qqDataRoot: () => pickQqRoot(home, override()),
    accountDir: (u: string) => findAccountDir(uid(u), home, override()),
    ntDbDir: (u: string) => findNtDbDir(uid(u), home, override()),
    ntDataDir: (u: string) => findNtDataDir(uid(u), home, override()),
    jiebaDictDir: () => findJiebaDictDir(home, override()),
    ntMsgDbPath: (u: string) => findNtMsgDb(uid(u), home, override()),
    groupInfoDbPath: (u: string) => findGroupInfoDb(uid(u), home, override()),
    profileInfoDbPath: (u: string) => findProfileInfoDb(uid(u), home, override()),
    miscDbPath: (u: string) => findMiscDb(uid(u), home, override()),
    buddyMsgFtsDbPath: (u: string) => findBuddyMsgFtsDb(uid(u), home, override()),
    groupMsgFtsDbPath: (u: string) => findGroupMsgFtsDb(uid(u), home, override()),
    emojiResourceDir: (u: string) => findEmojiResourceDir(uid(u), home, override()),
    marketFaceDir: (u: string) => findMarketFaceDir(uid(u), home, override()),
    emojiRecvDir: (u: string) => findEmojiRecvDir(uid(u), home, override()),
    personalEmojiDir: (u: string) => findPersonalEmojiDir(uid(u), home, override()),
    emojiRelatedDir: (u: string) => findEmojiRelatedDir(uid(u), home, override()),
    picDir: (u: string) => findPicDir(uid(u), home, override()),
    pttDir: (u: string) => findPttDir(uid(u), home, override()),
    videoDir: (u: string) => findVideoDir(uid(u), home, override()),
    fileDir: (u: string) => findFileDir(uid(u), home, override()),
    qqExePath: () => findQqExe(),
    prepareQqRuntimeModules: async (pid) => {
      modulesForPid(pid);
    },
    qqWrapperNodePath: (pid) => {
      // A confirmed pair from the running process wins: it is the only source
      // that reflects a hot update.
      if (pid !== undefined) {
        try {
          return modulesForPid(pid).wrapperPath;
        } catch {
          /* fall back to installed paths below */
        }
      }
      const hot = hotUpdateVersionDir();
      if (hot && existsSync(join(hot, 'wrapper.node'))) {
        // Offline callers still need the build QQ is actually running; the
        // installed tree may be older than the downloaded update.
        return join(hot, 'wrapper.node');
      }
      const exe = findQqExe();
      return exe ? findQqWrapperNode(exe) : null;
    },
    qqMajorNodePath: (pid) => {
      if (pid !== undefined) {
        try {
          return modulesForPid(pid).majorPath;
        } catch {
          /* fall back to installed paths below */
        }
      }
      const hot = hotUpdateVersionDir();
      if (hot && existsSync(join(hot, 'major.node'))) return join(hot, 'major.node');
      const exe = findQqExe();
      return exe ? findQqMajorNode(exe) : null;
    },
    qqVersion: () => {
      const hot = hotUpdateVersionDir();
      if (hot) return readQqVersion(join(hot, 'wrapper.node'));
      const exe = findQqExe();
      return readQqVersion(exe ? findQqWrapperNode(exe) : null);
    },
    // 在线判定只认数据库锁：该账号的 `nt_msg.db` 有没有被 QQ 持有。
    // 路径由本层解析（override→~/.config/QQ 候选链，没有硬编码），调用方只给 uin。
    isQqLoggedIn: (u: string) => resolveQqPid(u) !== null,
    // QQ records its own running-instance count in versions/setting.json.
    launcherCount: () => readLauncherCount(pickQqRoot(home, override())),
    resolveQqPid,
    resolveQqPidAsync: async (uin) => probeQqPid(uin),
    // SIP 是 macOS 的东西；Linux 上读内存的门槛是 yama ptrace_scope（可用，只是要
    // 关掉或提权），没有「根本读不了」这一档，所以恒为 null。
    sipEnabled: () => null,
  };
}

/**
 * Match a holder's process name against QQ, case-insensitively — Restart
 * Manager `strAppName` reports `QQ` / `QQ.exe`, Linux `/proc/<pid>/comm`
 * reports `qq`. A trailing `.exe` is stripped so one rule covers both.
 */
function isQqProcessName(name: string): boolean {
  return (
    name
      .trim()
      .toLowerCase()
      .replace(/\.exe$/, '') === 'qq'
  );
}
