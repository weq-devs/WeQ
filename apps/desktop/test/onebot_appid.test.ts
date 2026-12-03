// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { resolveOneBotAppid } from '../src/main/bot_runtime/appid';

describe('resolveOneBotAppid', () => {
  it('传入 pid 时先准备运行中模块并按 pid 读取 major.node 与 wrapper.node', async () => {
    const calls: string[] = [];
    const prepareQqRuntimeModules = vi.fn(async (pid: number) => {
      calls.push(`prepare:${pid}`);
    });
    const qqMajorNodePath = vi.fn((pid?: number) => {
      calls.push(`major:${pid ?? 'none'}`);
      return pid === 92456
        ? '/Users/test/QQ/versions/7.0.4-54985/major.node'
        : '/Applications/QQ.app/Contents/Resources/app/major.node';
    });
    const qqWrapperNodePath = vi.fn((pid?: number) => {
      calls.push(`wrapper:${pid ?? 'none'}`);
      return pid === 92456
        ? '/Users/test/QQ/versions/7.0.4-54985/wrapper.node'
        : '/Applications/QQ.app/Contents/Resources/app/wrapper.node';
    });
    const resolveAppidFromMajor = vi.fn((majorPath: string) =>
      majorPath.includes('7.0.4-54985')
        ? {
            appid: '537404076',
            qua: 'V1_MAC_NQ_7.0.4_54985_GW_B',
            version: '7.0.4',
            build: '54985',
          }
        : {
            appid: '537382843',
            qua: 'V1_MAC_NQ_7.0.1_52892_GW_B',
            version: '7.0.1',
            build: '52892',
          },
    );

    const result = await resolveOneBotAppid(
      { prepareQqRuntimeModules, qqMajorNodePath, qqWrapperNodePath },
      { resolveAppidFromMajor },
      92456,
    );

    expect(calls).toEqual(['prepare:92456', 'major:92456', 'wrapper:92456']);
    expect(result).toEqual({
      subAppId: 537404076,
      qua: 'V1_MAC_NQ_7.0.4_54985_GW_B',
      clientVersion: '7.0.4-54985',
      wrapperPath: '/Users/test/QQ/versions/7.0.4-54985/wrapper.node',
    });
  });

  it('prepareQqRuntimeModules 失败时返回 null，不回退到旧安装路径', async () => {
    const qqMajorNodePath = vi.fn(() => '/Applications/QQ.app/Contents/Resources/app/major.node');
    const qqWrapperNodePath = vi.fn(
      () => '/Applications/QQ.app/Contents/Resources/app/wrapper.node',
    );
    const resolveAppidFromMajor = vi.fn();

    const result = await resolveOneBotAppid(
      {
        prepareQqRuntimeModules: vi.fn(async () => {
          throw new Error('probe failed');
        }),
        qqMajorNodePath,
        qqWrapperNodePath,
      },
      { resolveAppidFromMajor },
      92456,
    );

    expect(result).toBeNull();
    expect(qqMajorNodePath).not.toHaveBeenCalled();
    expect(resolveAppidFromMajor).not.toHaveBeenCalled();
  });
});
