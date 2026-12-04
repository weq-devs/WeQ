// @vitest-environment node
import { createRequire } from 'node:module';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

// `trimDesktopPackage` 在签名前会校验包内的 remote-network 辅助程序（发布期
// 门禁）。这个用例只关心 resvg Darwin 绑定的裁剪，临时目录里没有那个二进制，
// 所以把校验桩掉 —— 它自己的行为由 `scripts/package-remote-network.test.mjs`
// 和 `authorization_package_hooks.test.ts` 覆盖。
vi.mock('../../../scripts/package-remote-network.mjs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../scripts/package-remote-network.mjs')>()),
  verifyPackagedRemoteNetwork: vi.fn(),
}));

import { trimDesktopPackage } from '../../../scripts/trim-desktop-package.mjs';
import { releaseDesktopManifest } from '../../../scripts/prepare-electron-builder-manifest.mjs';

const desktop = resolve(__dirname, '..');
const manifest = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'));
const rendererOnly = [
  '@tanstack/react-query',
  '@trpc/react-query',
  'd3',
  'dompurify',
  'lottie-web',
  'react-dom',
  'react-icons',
  'remark-gfm',
  'shiki',
  'streamdown',
  'zustand',
];

const require = createRequire(import.meta.url);

function findPackageDirectory(entry: string): string {
  let directory = dirname(entry);
  while (!existsSync(join(directory, 'package.json'))) {
    const parent = dirname(directory);
    if (parent === directory) throw new Error(`无法定位依赖包目录: ${entry}`);
    directory = parent;
  }
  return directory;
}

const builderRequire = createRequire(require.resolve('electron-builder/package.json'));
const appBuilderRequire = createRequire(builderRequire.resolve('app-builder-lib/package.json'));
const { load } = appBuilderRequire('js-yaml') as { load: (source: string) => unknown };
type BuildFiles = { files?: (string | { filter: string[] })[] };
type Config = BuildFiles &
  Record<'mac' | 'win' | 'linux', BuildFiles> & {
    electronLanguages: string[];
    asarUnpack: string[];
    extraResources: { from: string; to: string }[];
  };
const rawConfig = load(readFileSync(join(desktop, 'electron-builder.yml'), 'utf8')) as Config;
const { doMergeConfigs } = builderRequire('app-builder-lib/out/util/config/config') as {
  doMergeConfigs: (configs: Config[]) => Config;
};
const config = doMergeConfigs([rawConfig]);
type Matcher = {
  createFilter: () => (path: string, stat: ReturnType<typeof statSync>) => boolean;
};
const { getNodeModuleFileMatcher, getMainFileMatchers, getFileMatchers } = builderRequire(
  'app-builder-lib/out/fileMatcher',
) as {
  getFileMatchers: (...args: unknown[]) => Matcher[];
  getMainFileMatchers: (...args: unknown[]) => Matcher[];
  getNodeModuleFileMatcher: (
    source: string,
    destination: string,
    expand: (value: string) => string,
    platform: BuildFiles,
    packager: { config: BuildFiles; debugLogger: { isEnabled: boolean } },
  ) => Matcher;
};
const { Arch } = builderRequire('electron-builder') as { Arch: Record<string, number> };

describe('桌面发行包瘦身', () => {
  it('本地打包复用精简发布 manifest，不修改源码版本或工作区依赖声明', () => {
    const original = structuredClone(manifest);
    const release = releaseDesktopManifest(manifest);
    expect(release.version).toBe(manifest.version);
    expect(Object.keys(release.dependencies).some((name) => name.startsWith('@weq/'))).toBe(false);
    expect(release.dependencies).toHaveProperty('tar');
    expect(manifest).toEqual(original);
    expect(
      config.extraResources.some((entry) =>
        /node_modules\/(?:onnxruntime|@receptron\/laya|@huggingface\/tokenizers)/.test(entry.to),
      ),
    ).toBe(false);
  });
  it('仅保留中英文，macOS 使用实际的 lproj 名称', () => {
    expect(config.electronLanguages).toEqual(['en-US', 'en-GB', 'zh-CN', 'zh-TW']);
    expect(rawConfig.mac).toHaveProperty('electronLanguages', ['en', 'en_GB', 'zh_CN', 'zh_TW']);
  });
  it('转写引擎不再解包或内置，改由增强包准备', () => {
    const unpack = getFileMatchers(config, 'asarUnpack', '/fixture/package', {
      defaultSrc: desktop,
      customBuildOptions: {},
      globalOutDir: '/fixture/output',
      macroExpander: (value: string) => value,
    })[0].createFilter();
    // 匹配器接收 pnpm 的真实源路径，而不是扁平化后的 ASAR 路径。
    const source = realpathSync(join(desktop, 'node_modules/sherpa-onnx-node/package.json'));
    expect(unpack(source, statSync(source))).toBe(false);
    expect(
      config.extraResources.some((entry) => entry.to === 'node_modules/sherpa-onnx-node'),
    ).toBe(false);
  });
  it('sharp 的 libvips 按 pnpm 真实路径解包（smartUnpack 不认 .so.8.x 版本号）', () => {
    const unpack = getFileMatchers(config, 'asarUnpack', '/fixture/package', {
      defaultSrc: desktop,
      customBuildOptions: {},
      globalOutDir: '/fixture/output',
      macroExpander: (value: string) => value,
    })[0].createFilter();
    // pnpm 下 sharp 的真实路径在 node_modules/.pnpm 里，libvips 是它的同级包。
    // 2.5.3 的 Linux AppImage 就是因为这里没匹配上、libvips-cpp.so.8.18.7 留在
    // asar 内，启动即 dlopen 失败。
    // sharp 的 exports 不暴露 package.json，从入口文件向上定位包目录。
    const sharpDirectory = findPackageDirectory(realpathSync(require.resolve('sharp')));
    const imgDirectory = join(dirname(sharpDirectory), '@img');
    const libvips = readdirSync(imgDirectory).filter((name) => name.startsWith('sharp-libvips-'));
    expect(libvips.length, '宿主没装 sharp 的 libvips 可选依赖').toBeGreaterThan(0);
    const files: string[] = [];
    const walk = (directory: string) => {
      for (const item of readdirSync(directory, { withFileTypes: true })) {
        const file = join(directory, item.name);
        if (item.isDirectory()) walk(file);
        else files.push(file);
      }
    };
    for (const name of libvips) walk(join(imgDirectory, name));
    const detectLibcDir = findPackageDirectory(
      realpathSync(createRequire(join(sharpDirectory, 'package.json')).resolve('detect-libc')),
    );
    walk(detectLibcDir);
    expect(files.filter((file) => !unpack(file, statSync(file)))).toEqual([]);
  });
  it('未知架构在修改产物前报错', () => {
    expect(() => trimDesktopPackage({ arch: -1 })).toThrow('未知打包架构');
  });

  it('前端构建依赖不进入生产依赖，保留动态 require 和子进程需要的模块', () => {
    for (const name of rendererOnly) {
      expect(manifest.dependencies, name).not.toHaveProperty(name);
      expect(manifest.devDependencies, name).toHaveProperty(name);
    }
    for (const name of [
      'electron-trpc',
      '@trpc/client',
      '@trpc/server',
      'react',
      'exceljs',
      'sharp',
      '@resvg/resvg-js',
      'ws',
    ]) {
      expect(manifest.dependencies, name).toHaveProperty(name);
    }
    for (const name of [
      'onnxruntime-node',
      'onnxruntime-common',
      'sherpa-onnx-node',
      '@receptron/laya',
      '@huggingface/tokenizers',
    ]) {
      expect(manifest.dependencies, name).not.toHaveProperty(name);
      expect(manifest.devDependencies, name).toHaveProperty(name);
    }
  });

  it('主进程和预加载不在运行时引用被迁移的前端包', () => {
    const references: string[] = [];
    function walk(directory: string) {
      for (const item of readdirSync(directory, { withFileTypes: true })) {
        const file = join(directory, item.name);
        if (item.isDirectory()) walk(file);
        else if (file.endsWith('.ts')) {
          const source = ts.createSourceFile(
            file,
            readFileSync(file, 'utf8'),
            ts.ScriptTarget.Latest,
          );
          function check(value: string) {
            if (rendererOnly.some((name) => value === name || value.startsWith(`${name}/`)))
              references.push(`${file}: ${value}`);
          }
          function visit(node: ts.Node) {
            if (
              ts.isImportDeclaration(node) &&
              !node.importClause?.isTypeOnly &&
              ts.isStringLiteral(node.moduleSpecifier)
            )
              check(node.moduleSpecifier.text);
            if (
              ts.isExportDeclaration(node) &&
              !node.isTypeOnly &&
              node.moduleSpecifier &&
              ts.isStringLiteral(node.moduleSpecifier)
            )
              check(node.moduleSpecifier.text);
            // 同时覆盖 requireFromHere 等自定义 createRequire 名称。
            if (
              ts.isCallExpression(node) &&
              node.arguments[0] &&
              ts.isStringLiteral(node.arguments[0])
            )
              check(node.arguments[0].text);
            ts.forEachChild(node, visit);
          }
          visit(source);
        }
      }
    }
    walk(join(desktop, 'src/main'));
    walk(join(desktop, 'src/preload'));
    expect(references).toEqual([]);
  });

  for (const platform of ['mac', 'win', 'linux'] as const) {
    for (const arch of ['arm64', 'x64']) {
      it(`${platform}/${arch} 配置归一化后只收集运行文件，不收进源码和旧产物`, () => {
        const expand = (value: string) => value.replaceAll(/\$\{arch\}/g, arch);
        const debugLogger = { isEnabled: false };
        const matchers = getMainFileMatchers(
          desktop,
          '/fixture/package',
          expand,
          config[platform],
          { info: { projectDir: desktop, buildResourcesDir: 'build', config, debugLogger } },
          '/fixture/output',
          false,
        );
        expect(matchers).toHaveLength(1);
        const stat = statSync(join(desktop, 'package.json'));
        const mainIncludes = (file: string) =>
          matchers[0].createFilter()(join(desktop, file), stat);
        expect(mainIncludes('out/main/index.js')).toBe(true);
        expect(mainIncludes('out/renderer/index.html')).toBe(true);
        expect(mainIncludes('out/types-node/index.d.ts')).toBe(false);
        expect(mainIncludes('out/types-web/index.d.ts')).toBe(false);
        expect(mainIncludes('package.json')).toBe(true);
        expect(mainIncludes('src/main/index.ts')).toBe(false);
        expect(mainIncludes('dist/preview.js')).toBe(false);
        expect(mainIncludes('release/old/mac-arm64/weQ.app/Contents/Resources/app.asar')).toBe(
          false,
        );
        const matcher = getNodeModuleFileMatcher(
          desktop,
          '/fixture/package',
          expand,
          config[platform],
          { config, debugLogger: { isEnabled: false } },
        ).createFilter();
        const includes = (file: string) => matcher(join(desktop, file), stat);
        expect(includes('node_modules/exceljs/dist/exceljs.min.js')).toBe(false);
        expect(includes('node_modules/exceljs/lib/doc/workbook.js')).toBe(true);
        expect(includes('node_modules/exceljs/excel.js')).toBe(true);
        expect(includes('node_modules/exceljs/LICENSE')).toBe(true);
        expect(includes('node_modules/exceljs/lib/doc/workbook.js.map')).toBe(false);
        expect(includes('node_modules/sharp/lib/index.js')).toBe(true);
        for (const name of [
          'onnxruntime-node',
          'onnxruntime-common',
          'sherpa-onnx-node',
          `sherpa-onnx-${platform}-${arch}`,
          '@receptron/laya',
          '@huggingface/tokenizers',
        ])
          expect(includes(`node_modules/${name}/package.json`), name).toBe(false);
        expect(includes('node_modules/zod/index.d.cts')).toBe(false);
        expect(includes(`node_modules/@resvg/resvg-js-linux-${arch}-gnu/resvgjs.node`)).toBe(true);
        expect(includes('node_modules/@resvg/resvg-js-win32-x64-msvc/resvgjs.node')).toBe(true);
      });

      it(`${platform}/${arch} 签名前仅移除非目标 Darwin 绑定，不碰其余资源`, () => {
        const directory = mkdtempSync(join(desktop, 'node_modules/.weq-package-test-'));
        const resources =
          platform === 'mac'
            ? join(directory, 'weQ.app/Contents/Resources')
            : join(directory, 'resources');
        const modules = join(resources, 'app.asar.unpacked/node_modules');
        const candidates = [
          '@resvg/resvg-js-darwin-arm64',
          '@resvg/resvg-js-darwin-x64',
          '@resvg/resvg-js-linux-x64-gnu',
          'sharp',
          'sherpa-onnx-darwin-arm64',
        ];
        try {
          for (const name of candidates) mkdirSync(join(modules, name), { recursive: true });
          const frameworkResources = join(
            resources,
            '../Frameworks/Electron Framework.framework/Resources',
          );
          if (platform === 'mac') {
            for (const language of ['en', 'en_GB', 'zh_CN', 'zh_TW', 'ja'])
              mkdirSync(join(frameworkResources, `${language}.lproj`), { recursive: true });
          }
          const dress = join(resources, 'resources/dress');
          mkdirSync(dress, { recursive: true });
          writeFileSync(
            join(dress, 'index-manifest.json'),
            readFileSync(join(desktop, '../../resources/dress/index-manifest.json')),
          );
          const daemon = join(resources, 'resources/weqbot/weqbot-daemon.mjs');
          const daemonContent = 'export {};\n';
          const trim = () =>
            trimDesktopPackage({
              appOutDir: directory,
              electronPlatformName:
                platform === 'mac' ? 'darwin' : platform === 'win' ? 'win32' : 'linux',
              arch: Arch[arch],
              packager: {
                appInfo: { productFilename: 'weQ' },
                config,
                platformSpecificBuildOptions: rawConfig[platform],
              },
            });
          if (platform === 'mac' && arch === 'arm64') {
            expect(trim).toThrow('缺少 OneBot daemon');
          }
          mkdirSync(dirname(daemon), { recursive: true });
          writeFileSync(daemon, daemonContent);
          trim();
          expect(readFileSync(daemon, 'utf8')).toBe(daemonContent);
          if (platform === 'mac')
            expect(readdirSync(frameworkResources).sort()).toEqual([
              'en.lproj',
              'en_GB.lproj',
              'zh_CN.lproj',
              'zh_TW.lproj',
            ]);
          for (const name of candidates) {
            const expected = name.includes('resvg-js-darwin-')
              ? platform === 'mac' && name.endsWith(`-${arch}`)
              : true;
            expect(readdirSync(modules, { recursive: true }).includes(name)).toBe(expected);
          }
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      });
    }
  }
});
