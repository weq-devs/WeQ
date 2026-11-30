// @vitest-environment node
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { settingDefinition } from '@weq/service/settings-catalog';
import { describe, expect, it, vi } from 'vitest';
import {
  APP_SEARCH_ENTRIES,
  findLinkedAppEntry,
  searchAppEntries,
} from '../src/renderer/src/components/search/appSearchCatalog';
import { DEFAULT_EXPORT_MODE } from '../src/renderer/src/views/export/exportScope';
import type { SettingsClient } from '../src/shared/feature_access';

const surface = vi.hoisted(() => ({ client: 'desktop' as SettingsClient }));
vi.mock('../src/renderer/src/lib/clientSurface', () => ({ clientSurface: () => surface.client }));

// 从实际控件取名称，避免覆盖测试和目录共同抄漏同一个新增选项。
const pages = {
  CallRecordingSection: 'call-recording',
  QzoneSettingsSection: 'qzone',
  RemotePanel: 'remote',
  RemoteSection: 'browser-access',
  StartupSection: 'startup',
  McpServerSection: 'mcp',
  AssistantSection: 'assistant',
  PrivacySection: 'privacy',
  ChatImageCacheSettings: 'resource-loading',
} as const;

describe('功能目录与真实设置控件同步', () => {
  it('独立 Web 搜索和功能链接均不跳到占位管理页', () => {
    expect(findLinkedAppEntry('settings.page.remote')).toBeDefined();
    surface.client = 'standalone-web';
    try {
      expect(findLinkedAppEntry('settings.page.remote')).toBeUndefined();
      expect(findLinkedAppEntry('setting:startup-enabled')).toBeUndefined();
      expect(
        searchAppEntries('手机连接').some((entry) => entry.id === 'settings.page.remote'),
      ).toBe(false);
      expect(
        searchAppEntries('启动时进入').some((entry) => entry.id === 'setting:startup-page'),
      ).toBe(true);
    } finally {
      surface.client = 'desktop';
    }
  });
  it('移除后台服务搜索入口，关闭窗口相关搜索定位到启动与退出', () => {
    expect(
      APP_SEARCH_ENTRIES.some(
        (entry) =>
          entry.target.kind === 'setting' && String(entry.target.section) === 'background-services',
      ),
    ).toBe(false);
    expect(searchAppEntries('后台服务')).toEqual([]);
    for (const keyword of ['关闭窗口', '最小化到托盘', '退出时停止']) {
      expect(
        searchAppEntries(keyword).some(
          (entry) =>
            entry.target.kind === 'setting' &&
            entry.target.section === 'startup' &&
            entry.target.settingId === 'window-close-behavior',
        ),
      ).toBe(true);
    }
  });
  it('导出菜单与搜索种类双向覆盖，移除的种类不会继续出现在搜索目标中', () => {
    const url = new URL('../src/renderer/src/views/ExportView.tsx', import.meta.url);
    const source = ts.createSourceFile(
      'ExportView.tsx',
      readFileSync(url, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const modes = new Set<string>();
    function visit(node: ts.Node) {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'MODES' &&
        node.initializer
      ) {
        let array: ts.ArrayLiteralExpression | undefined;
        function findArray(value: ts.Node) {
          if (array) return;
          if (ts.isArrayLiteralExpression(value)) array = value;
          else ts.forEachChild(value, findArray);
        }
        findArray(node.initializer);
        expect(array, 'MODES 必须来自真实菜单数组').toBeDefined();
        for (const item of array!.elements) {
          if (!ts.isObjectLiteralExpression(item)) continue;
          for (const prop of item.properties) {
            if (!ts.isPropertyAssignment(prop) || prop.name.getText(source) !== 'id') continue;
            const id = prop.initializer;
            if (ts.isStringLiteral(id)) modes.add(id.text);
            else if (ts.isIdentifier(id) && id.text === 'DEFAULT_EXPORT_MODE')
              modes.add(DEFAULT_EXPORT_MODE);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    expect(modes.size).toBeGreaterThan(0);
    const indexed = new Set<string>(
      APP_SEARCH_ENTRIES.flatMap((entry) =>
        entry.target.kind === 'tool' && entry.target.exportMode ? [entry.target.exportMode] : [],
      ),
    );
    for (const mode of modes) expect(indexed.has(mode), `菜单种类未收录: ${mode}`).toBe(true);
    // 定时执行沿用聊天消息面板，不再单独占菜单项。
    for (const mode of indexed)
      expect(mode === 'scheduled' || modes.has(mode), `搜索种类已过时: ${mode}`).toBe(true);
  });
  it.each(Object.entries(pages))('%s 的公开设置行可在所属页面检索', (file, section) => {
    const url = new URL(`../src/renderer/src/components/settings/${file}.tsx`, import.meta.url);
    const source = ts.createSourceFile(
      file,
      readFileSync(url, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const labels: string[] = [];
    function visit(node: ts.Node) {
      if (
        (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
        node.tagName.getText(source) === 'Row'
      ) {
        let labelFound = false;
        for (const attr of node.attributes.properties) {
          if (
            ts.isJsxAttribute(attr) &&
            attr.name.getText(source) === 'label' &&
            attr.initializer &&
            ts.isStringLiteral(attr.initializer)
          ) {
            labels.push(attr.initializer.text);
            labelFound = true;
          }
        }
        if (!labelFound)
          for (const attr of node.attributes.properties)
            if (
              ts.isJsxAttribute(attr) &&
              attr.name.getText(source) === 'settingId' &&
              attr.initializer &&
              ts.isStringLiteral(attr.initializer)
            )
              labels.push(settingDefinition(attr.initializer.text).label);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) {
      // 录音页只放跳转入口，实际开关和搜索结果都归 QQ 高级工具。
      const isCallTrace =
        file === 'CallRecordingSection' && ['通话抓包', '记录 UDP 流量'].includes(label);
      expect(
        searchAppEntries(label).some(
          (entry) =>
            entry.target.kind === 'setting' &&
            (isCallTrace
              ? entry.target.section === 'diagnostics' &&
                entry.target.settingId === 'call-udp-trace'
              : entry.target.section === section),
        ),
        `${file}: ${label}`,
      ).toBe(true);
    }
  });
});
