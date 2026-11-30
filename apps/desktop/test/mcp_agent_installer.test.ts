// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { parse } from 'jsonc-parser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installMcpAgents, listMcpAgentTargets } from '../src/main/mcp/agent_installer';

const current = { url: 'http://127.0.0.1:48765', token: 'test-token' };
const currentEntry = {
  type: 'http',
  url: current.url,
  headers: { Authorization: `Bearer ${current.token}` },
};
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(os.tmpdir(), 'weq-mcp-agent-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  vi.stubEnv('APPDATA', join(home, 'AppData', 'Roaming'));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function makeUserDir(product: string): string {
  const platformDirs: Partial<Record<NodeJS.Platform, string[]>> = {
    darwin: ['Library', 'Application Support'],
    win32: ['AppData', 'Roaming'],
  };
  const dir = join(home, ...(platformDirs[process.platform] ?? ['.config']), product, 'User');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function scan(key: string) {
  return listMcpAgentTargets(current).find((target) => target.key === key);
}

describe('VS Code MCP installation', () => {
  it('recognizes an existing user-profile server in JSONC and skips rewriting it', () => {
    const configPath = join(makeUserDir('Code'), 'mcp.json');
    const config = `{
  // User's MCP servers
  "servers": {
    "weq": {
      "headers": ${JSON.stringify(currentEntry.headers)},
      "url": ${JSON.stringify(current.url)},
      "type": "http",
    },
  },
}\n`;
    writeFileSync(configPath, config);

    expect(scan('vs-code')).toMatchObject({
      configPath,
      available: true,
      installed: true,
      upToDate: true,
    });
    expect(installMcpAgents(['vs-code'], current)[0]?.status).toBe('up-to-date');
    expect(readFileSync(configPath, 'utf8')).toBe(config);
  });

  it('updates only WeQ in the Insiders MCP file, preserving unrelated data and comments', () => {
    const dir = makeUserDir('Code - Insiders');
    const configPath = join(dir, 'mcp.json');
    const settingsPath = join(dir, 'settings.json');
    const settings = '{ "editor.fontSize": 14 }';
    writeFileSync(settingsPath, settings);
    writeFileSync(
      configPath,
      `{
  "inputs": [{ "id": "example", "type": "promptString" }],
  "servers": {
    // Keep this other server
    "other": { "command": "example", "type": "stdio" },
    "weq": ${JSON.stringify({ ...currentEntry, url: 'http://127.0.0.1:48764' })},
  },
}\n`,
    );

    expect(scan('vs-code-insiders')).toMatchObject({
      configPath,
      installed: true,
      upToDate: false,
    });
    expect(installMcpAgents(['vs-code-insiders'], current)[0]?.status).toBe('updated');
    expect(scan('vs-code-insiders')).toMatchObject({ installed: true, upToDate: true });
    const updated = readFileSync(configPath, 'utf8');
    expect(updated).toContain('// Keep this other server');
    expect(parse(updated, [], { allowTrailingComma: true })).toEqual({
      inputs: [{ id: 'example', type: 'promptString' }],
      servers: { other: { command: 'example', type: 'stdio' }, weq: currentEntry },
    });
    expect(readFileSync(settingsPath, 'utf8')).toBe(settings);
  });

  it('creates mcp.json for a first install instead of writing to legacy settings', () => {
    const dir = makeUserDir('Code');
    const configPath = join(dir, 'mcp.json');
    const settingsPath = join(dir, 'settings.json');
    const legacy = JSON.stringify({ mcp: { servers: { weq: currentEntry } } });
    writeFileSync(settingsPath, legacy);

    expect(scan('vs-code')).toMatchObject({ available: true, installed: false });
    expect(installMcpAgents(['vs-code'], current)[0]).toMatchObject({
      configPath,
      status: 'installed',
    });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({
      servers: { weq: currentEntry },
    });
    expect(readFileSync(settingsPath, 'utf8')).toBe(legacy);
  });

  it('does not overwrite a malformed MCP config', () => {
    const configPath = join(makeUserDir('Code'), 'mcp.json');
    const broken = '{ "servers": { "other": } }';
    writeFileSync(configPath, broken);

    expect(scan('vs-code')?.error).toBeTruthy();
    expect(installMcpAgents(['vs-code'], current)[0]?.status).toBe('error');
    expect(readFileSync(configPath, 'utf8')).toBe(broken);
  });
});
