/**
 * Bundle the server and its sidecar workers into `dist/`.
 *
 * Per-platform by design: each release runner builds its own archive, so
 * `native/` only carries the platform/arch this machine
 * is packaging for. `@weq/native`'s loader picks
 * `native/<process.platform>/<process.arch>` at runtime.
 *
 * `.node` addons stay external — esbuild can't inline them, and they don't need
 * rebuilding anyway (both are N-API, so the same binary loads under plain Node
 * and under Electron).
 */

import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRevision } from '../../../scripts/build-revision.mjs';
import { currentTarget, LABELS, nativeRel } from './platform.mjs';
import { readRuntimeSource, runtimeManifest } from './runtime-deps.mjs';
import {
  checkDressManifest,
  includeSharedResource,
  verifyPackagedDressResources,
} from '../../../scripts/dress-artifacts.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(here, '..');
const repoRoot = resolve(appRoot, '../..');
const dist = resolve(process.env.WEQ_WEB_DIST ?? join(appRoot, 'dist'));
const desktopMain = join(repoRoot, 'apps/desktop/src/main');
const desktopRequire = createRequire(join(repoRoot, 'apps/desktop/package.json'));

const NATIVE_SRC = join(repoRoot, 'native');
const RESOURCES_SRC = join(repoRoot, 'resources');

// `scripts/set-version.mjs` stamps this from the release tag; baked in so the
// running server can report its own version without reading package.json.
const { version } = JSON.parse(readFileSync(join(appRoot, 'package.json'), 'utf8'));
const runtimeSource = readRuntimeSource(repoRoot);
const range = /^\^(\d+)\.(\d+)\.(\d+) \|\| >=(\d+)$/.exec(runtimeSource.manifest.engines.node);
if (!range) throw new Error('Web Node 版本要求必须指定兼容版本和推荐主版本');
const [, compatMajor, compatMinor, compatPatch, recommendedMajor] = range;
const compatMin = `${compatMajor}.${compatMinor}.${compatPatch}`;
const nodeRequirement = `Node.js ${recommendedMajor} 或更高，或 ${compatMin} 及以上的 ${compatMajor}.x`;

/**
 * Native 绑定及 worker 按路径载入的 WASM 依赖不能内联；随服务端 manifest 安装。
 */
const NATIVE_DEPS = runtimeSource.manifest.dependencies;

/**
 * Entries that must stay SEPARATE files on disk, because the server spawns them
 * by path rather than importing them:
 *   - attachWorker    — run as a pkexec child (linux, unprivileged host only)
 *   - transcribeWorker — `fork`ed so a sherpa-onnx SIGSEGV can't take the server
 *                        down with it
 *   - intentSenseWorker — `fork`ed to keep Laya ONNX inference out of the server
 *                        process (see desktop intent_sense/bridge.ts)
 * All are `.mjs` so Node loads them as ESM regardless of the nearest
 * package.json. `attach_elevation.ts` / `transcribe/engine.ts` /
 * `intent_sense/bridge.ts` look for these exact names next to the main bundle.
 */
const ENTRIES = {
  server: join(appRoot, 'src/server/index.ts'),
  imageWorker: join(desktopMain, 'image_worker.ts'),
  qqSyncWorker: join(desktopMain, 'qq_sync/worker.ts'),
  coverWorker: join(desktopMain, 'cover_worker.ts'),
  analysisReportsWorker: join(repoRoot, 'packages/service/src/account/analysis_reports_worker.mjs'),
  annualReportWorker: join(repoRoot, 'packages/service/src/account/annual_report/worker.ts'),
  attachWorker: join(desktopMain, 'attach_worker.ts'),
  backupProbeWorker: join(desktopMain, 'backup_probe_worker.ts'),
  transcribeWorker: join(desktopMain, 'transcribe/worker.ts'),
  intentSenseWorker: join(desktopMain, 'intent_sense/worker.ts'),
};

const shared = {
  bundle: true,
  platform: 'node',
  target: `node${compatMajor}`,
  format: 'esm',
  external: [...Object.keys(NATIVE_DEPS), 'sherpa-onnx-node', '@receptron/laya', '*.node'],
  // The UMD entry hides relative requires behind its factory argument; bundle its ESM entry.
  alias: { 'jsonc-parser': desktopRequire.resolve('jsonc-parser/lib/esm/main.js') },
  banner: {
    // Bundled CJS deps reach for CJS globals that don't exist in an ESM bundle.
    //   - `require`: esbuild's dynamic-require stub checks `typeof require` and
    //     defers to it when defined, so defining it here turns "Dynamic require
    //     of crypto is not supported" (exceljs) into a working call.
    //   - `__filename`/`__dirname`: provided under mangled names + `define`d,
    //     because bundled chunks already declare their own `__dirname` and a
    //     direct declaration would collide.
    js: [
      "import { createRequire as __weqCreateRequire } from 'node:module';",
      "import { fileURLToPath as __weqFromFileUrl } from 'node:url';",
      "import { dirname as __weqDirname } from 'node:path';",
      'const require = __weqCreateRequire(import.meta.url);',
      'const __weqFilename = __weqFromFileUrl(import.meta.url);',
      'const __weqDirnameValue = __weqDirname(__weqFilename);',
    ].join('\n'),
  },
  define: {
    __filename: '__weqFilename',
    __dirname: '__weqDirnameValue',
    __WEQ_VERSION__: JSON.stringify(version),
    __WEQ_BUILD_REVISION__: JSON.stringify(buildRevision(repoRoot)),
  },
  logLevel: 'info',
};

for (const [name, entry] of Object.entries(ENTRIES)) {
  await build({ ...shared, entryPoints: [entry], outfile: join(dist, `${name}.mjs`) });
}

// native/ — only the packaging target's subtree (built on its own runner).
const target = currentTarget();
const nativeRelPath = nativeRel(target);
const nativeSrc = join(NATIVE_SRC, nativeRelPath);
if (!existsSync(nativeSrc)) {
  console.error(`\nnative/${nativeRelPath} not found at ${nativeSrc} — the build would not run.`);
  process.exit(1);
}
rmSync(join(dist, 'native'), { recursive: true, force: true });
mkdirSync(dirname(join(dist, 'native', nativeRelPath)), { recursive: true });
cpSync(nativeSrc, join(dist, 'native', nativeRelPath), { recursive: true });

// resources/ — brand assets etc. read at runtime.
if (existsSync(RESOURCES_SRC)) {
  checkDressManifest(repoRoot);
  rmSync(join(dist, 'resources'), { recursive: true, force: true });
  cpSync(RESOURCES_SRC, join(dist, 'resources'), {
    recursive: true,
    filter: (source) => includeSharedResource(source, RESOURCES_SRC),
  });
  verifyPackagedDressResources(join(dist, 'resources'));
}

// A manifest so `node server.mjs` resolves `ws` without a full install.
mkdirSync(dist, { recursive: true });
writeFileSync(
  join(dist, 'package.json'),
  `${JSON.stringify(runtimeManifest(runtimeSource, version), null, 2)}\n`,
);
// Both launchers use the same check before accessing node_modules.
writeFileSync(
  join(dist, 'check-node.cjs'),
  `const [major, minor, patch] = process.versions.node.split('.').map(Number);
const compatible = major === ${compatMajor} &&
  (minor > ${compatMinor} || (minor === ${compatMinor} && patch >= ${compatPatch}));
if (major < ${recommendedMajor} && !compatible) {
  console.error('当前 Node.js 为 v' + process.versions.node + '，需要 ${nodeRequirement}。');
  process.exitCode = 1;
}
`,
);

writeLaunchers();

writeFileSync(
  join(dist, 'README.txt'),
  [
    'WeQ Web — 浏览器版',
    '',
    `需要 ${nodeRequirement}（不内置，推荐 ${recommendedMajor} LTS）。`,
    '',
    '启动：',
    '  Windows：双击 start.bat',
    '  Linux  ：./start.sh',
    '',
    '（依赖已随包预装。若自行删了 node_modules，启动脚本通过锁定版本的 pnpm 按冻结锁文件补回。）',
    '',
    '然后浏览器打开终端里打印的地址，用访问令牌登录。',
    '自动生成的令牌会打印到终端；显式设置 WEQ_TOKEN 时不再打印令牌值。',
    '',
    '环境变量：',
    '  WEQ_TOKEN       访问令牌。绑定到非本机地址时必须显式设置。',
    '  WEQ_HOST        监听地址，默认 127.0.0.1。设为 0.0.0.0 才对外可见。',
    '  WEQ_PORT        首选端口，默认 7690；最多尝试 10 个候选端口，回退跳过其他 WeQ 服务预留范围。',
    '  WEQ_EXPORT_DIR  导出目录，默认 ./weq-exports',
    '  WEQ_DATA_DIR    日志父目录，默认 ./weq-data；日志写入 logs/ 子目录',
    '',
    '⚠ 对外暴露前请务必放在 HTTPS 反向代理之后，并设置一个足够长的 WEQ_TOKEN。',
    '   这个服务能读取该机器上 QQ 的全部本地聊天记录。',
    '',
    'Linux：本地读取、缓存凭据快登和扫码取密钥不需要向 QQ 注入 hook。',
    '只有读取运行中 QQ 的会话物料时才涉及 ptrace 权限；普通读取失败后尝试',
    '已有授权或临时 sudo。无密码提示环境时，先由部署方配置所需权限。',
    '如确需以 root 运行服务，请同时限制监听范围和访问来源。',
    '',
    `本压缩包为单平台包：${LABELS[target]}。`,
    `native/ 只含该平台的原生模块；助手资源服务随当前 Web 进程运行。`,
    '其它平台请下载对应的 weq-web-<版本>-<平台>.tar.gz。',
    '',
    '完整说明： https://github.com/weq-devs/WeQ/blob/main/apps/web/README.md',
  ].join('\n'),
);

/**
 * Emit the two launchers. They exist so a user can double-click / `./start.sh`
 * instead of remembering the `node` invocation — and, more usefully, so a
 * missing or too-old Node fails with an actionable message rather than
 * "command not found" or a syntax error from inside the bundle.
 */
function writeLaunchers() {
  writeFileSync(
    join(dist, 'start.bat'),
    [
      '@echo off',
      'setlocal',
      'cd /d "%~dp0"',
      '',
      'where node >nul 2>nul',
      'if errorlevel 1 (',
      '  echo.',
      '  echo   没有找到 Node.js。',
      `  echo   请先安装 Node.js ${recommendedMajor} LTS： https://nodejs.org/`,
      '  echo.',
      '  pause',
      '  exit /b 1',
      ')',
      '',
      'node check-node.cjs',
      'if errorlevel 1 (',
      '  echo.',
      '  echo   请到 https://nodejs.org/ 升级。',
      '  echo.',
      '  pause',
      '  exit /b 1',
      ')',
      '',
      'if not exist "node_modules" (',
      '  echo 正在安装依赖...',
      `  call npx --yes ${runtimeSource.packageManager} install --prod --frozen-lockfile --ignore-scripts --ignore-workspace --node-linker=hoisted || exit /b 1`,
      ')',
      '',
      'node server.mjs %*',
      'pause',
      '',
    ].join('\r\n'),
  );

  writeFileSync(
    join(dist, 'start.sh'),
    [
      '#!/bin/sh',
      'set -e',
      'cd "$(dirname "$0")"',
      '',
      'if ! command -v node >/dev/null 2>&1; then',
      '  echo',
      '  echo "  没有找到 Node.js。"',
      `  echo "  请先安装 Node.js ${recommendedMajor} LTS："`,
      `  echo "    Debian/Ubuntu:  curl -fsSL https://deb.nodesource.com/setup_${recommendedMajor}.x | sudo -E bash - && sudo apt install -y nodejs"`,
      '  echo "    其它发行版:      https://nodejs.org/"',
      '  echo',
      '  exit 1',
      'fi',
      '',
      'if ! node check-node.cjs; then',
      '  echo',
      '  echo "  升级方式见 https://nodejs.org/"',
      '  echo',
      '  exit 1',
      'fi',
      '',
      '# 仅在线内存读取涉及 ptrace；不把普通用户启动误报成无法取密钥。',
      'if [ "$(id -u)" -ne 0 ]; then',
      '  echo',
      '  echo "  提示：当前以普通用户运行。本地读取、快登或扫码取密钥无需注入 QQ。"',
      '  echo "        在线内存读取可能需要 ptrace 权限，将先尝试已有授权或临时 sudo。"',
      '  echo "        无密码提示环境时，请先由部署方配置所需权限。"',
      '  echo',
      'fi',
      '',
      'if [ ! -d node_modules ]; then',
      '  echo "正在安装依赖..."',
      `  npx --yes ${runtimeSource.packageManager} install --prod --frozen-lockfile --ignore-scripts --ignore-workspace --node-linker=hoisted`,
      'fi',
      '',
      'exec node server.mjs "$@"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
}

console.log(`\n  built → ${dist}`);
console.log('  contents: server.mjs + workers + public/ + native/ + resources/ + start.sh/bat\n');
