// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TRPCError } from '@trpc/server';
import { UserConfigService, type McpServerConfig } from '@weq/service';
import { expect, it, vi } from 'vitest';
import { bootstrapRouter } from '../src/main/ipc/routers/bootstrap';
import { router } from '../src/main/ipc/trpc';
import { createWebHost } from '../src/main/web/host';

const state = vi.hoisted(() => ({
  userConfig: null as UserConfigService | null,
  port: null as number | null,
  applyMcp: vi.fn(async (config: McpServerConfig) => {
    state.port = config.enabled ? config.port + 1 : null;
  }),
}));
vi.mock('../src/main/context/app_context', () => ({
  requireBootstrap: () => ({ userConfig: state.userConfig }),
  getAppContext: () => ({ applyMcp: state.applyMcp }),
}));
vi.mock('../src/main/desktop_services/host', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/desktop_services/host')>()),
  hasDesktopServices: () => true,
  desktopMcpStatus: async () => ({ running: state.port !== null, port: state.port }),
}));

it('配对的 Remote 可启停和改端口，但不能取得默认令牌或管理授权', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-mcp-settings-'));
  try {
    state.userConfig = new UserConfigService({ appDataRoot: () => root }, true);
    const app = router({ bootstrap: bootstrapRouter });
    const host = { ...createWebHost({ exportDir: root, version: 'test' }), accountScoped: true };
    let authorized = true;
    const remote = app.createCaller({
      host: { ...host, remoteClient: true },
      authorize: () => {
        if (!authorized) throw new TRPCError({ code: 'UNAUTHORIZED' });
      },
    }).bootstrap;
    const desktop = app.createCaller({ host }).bootstrap;

    await expect(remote.getMcpStatus()).resolves.toMatchObject({ enabled: false, running: false });
    expect(await remote.setMcpEnabled({ enabled: true })).toMatchObject({
      enabled: true,
      token: '',
    });
    const { token } = await desktop.getMcpStatus();
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    expect(await remote.setMcpPort({ port: 32000 })).toEqual({
      enabled: true,
      port: 32001,
      token: '',
    });
    expect(state.applyMcp).toHaveBeenLastCalledWith({ enabled: true, port: 32000, token });
    await expect(remote.getMcpStatus()).resolves.toMatchObject({
      token: '',
      running: true,
      configuredPort: 32000,
      port: 32001,
    });
    expect((await remote.getSettings()).mcp.token).toBe('');

    for (const call of [
      () => remote.getMcpClientConfig(),
      () => remote.regenerateMcpToken(),
      () => remote.getMcpAccountGrants(),
      () =>
        remote.setMcpAccountGrant({ id: 'a'.repeat(64), configId: 'other', permission: 'read' }),
      () => remote.createMcpAccountToken({ label: 'other' }),
      () => remote.revokeMcpAccountToken({ id: 'a'.repeat(64) }),
      () => remote.listMcpAgentTargets(),
      () => remote.installMcpToAgents({ targets: ['codex'] }),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }

    expect(await remote.setMcpEnabled({ enabled: false })).toEqual({
      enabled: false,
      port: 32000,
      token: '',
    });
    await expect(desktop.getMcpStatus()).resolves.toMatchObject({ token, running: false });
    authorized = false;
    await expect(remote.setMcpEnabled({ enabled: true })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(state.userConfig.getSettings().mcp.enabled).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
