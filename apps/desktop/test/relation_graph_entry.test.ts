import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { Storage } from 'happy-dom';
import { PageSnapshots } from '../src/renderer/src/components/PageSnapshots';
import { graphNodeLabel } from '../src/renderer/src/components/relationGraph/graphModel';
import { RelationGraphView } from '../src/renderer/src/components/relationGraph/RelationGraphView';
import { buildGroups } from '../src/renderer/src/components/relationGraph/graphGroups';
import { buildCompactPeopleGraph } from '../src/renderer/src/components/relationGraph/graphTopology';
import type { GraphSimulationCommand } from '../src/renderer/src/components/relationGraph/graphSimulationProtocol';
import type {
  RenderableGraph,
  RelationGraphData,
} from '../src/renderer/src/components/relationGraph/types';
import { pageSnapshots } from '../src/renderer/src/lib/pageSnapshots';

const renderedGraphs = vi.hoisted(() => [] as RenderableGraph[]);

const query = vi.hoisted(() => ({
  data: undefined as RelationGraphData | undefined,
  isLoading: true,
}));

const memberRefresh = vi.hoisted(() => ({ refresh: vi.fn(), refreshing: false, ready: true }));
vi.mock('../src/renderer/src/hooks/useGroupMemberRefresh', () => ({
  useGroupMemberRefresh: () => memberRefresh,
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    account: {
      getRelationGraph: { useQuery: () => query },
      getRelationGraphSummary: {
        useQuery: () => ({
          isLoading: query.isLoading,
          data: query.data && {
            revision: String(query.data.builtAt),
            people: query.data.nodes.length,
            groups: query.data.groups.length,
            pairs: 0,
          },
        }),
      },
      getHomeDress: { useQuery: () => ({ data: undefined }) },
    },
  },
  client: {},
}));

// 布局引擎不参与入口判断，避免在 DOM 单测中启动动画或读取画布。
vi.mock('../src/renderer/src/components/relationGraph/GraphCanvas', () => ({
  GraphCanvas: ({ graph, onSelect, repulsion }) => {
    renderedGraphs.push(graph);
    return h(
      'div',
      { 'data-testid': 'graph-canvas', 'data-repulsion': repulsion },
      graph.nodes.map((node) =>
        h(
          'button',
          {
            key: node.id,
            'data-kind': node.kind,
            onClick: (event: React.MouseEvent<HTMLButtonElement>) =>
              onSelect(node, { x: 320, y: 240 }, event),
          },
          graphNodeLabel(node),
        ),
      ),
    );
  },
}));

vi.mock('../src/renderer/src/im-template/template/profilePanes', () => ({
  GroupProfileDialog: ({ conversation, anchor, onClose }) =>
    h(
      'div',
      {
        'data-testid': 'group-profile',
        'data-anchor-left': anchor?.style.left,
        'data-anchor-top': anchor?.style.top,
      },
      conversation.group.name,
      h('button', { onClick: onClose }, '关闭群名片'),
    ),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  memberRefresh.refreshing = false;
  memberRefresh.refresh.mockClear();
  renderedGraphs.length = 0;
});

it('两张图共用斥力滑块范围，群聊网络保留已保存的实际斥力', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  vi.useFakeTimers();
  query.isLoading = false;
  query.data = {
    selfUin: '',
    nodes: [],
    groups: [{ code: 'g1', name: '合成群聊', memberCount: 12, sharedCount: 0, myLevel: 0 }],
    scannedGroups: 1,
    builtAt: 0,
  };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const scope = 'graph-repulsion';
  const render = (visible = true) =>
    act(() => root.render(h(PageSnapshots, { scope }, visible ? h(RelationGraphView) : null)));
  const click = (selector: string) =>
    act(() => host.querySelector<HTMLButtonElement>(selector)!.click());
  const slider = () => host.querySelector<HTMLInputElement>('input[aria-label="斥力强度"]')!;
  const actual = () =>
    Number(host.querySelector('[data-testid="graph-canvas"]')?.getAttribute('data-repulsion'));
  try {
    render();
    click('.weq-relhome-cta');
    expect([slider().min, slider().max, slider().step, slider().value]).toEqual([
      '25',
      '250',
      '5',
      '100',
    ]);
    click('[title="群聊网络"]');
    expect([slider().min, slider().max, slider().step, slider().value]).toEqual([
      '25',
      '250',
      '5',
      '100',
    ]);
    expect(actual()).toBe(156);
    act(() => {
      const input = slider();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '250');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(actual()).toBe(1200);
    act(() => vi.advanceTimersByTime(140));
    pageSnapshots.flush();
    render(false);
    render();
    expect(slider().value).toBe('250');
    expect(actual()).toBe(1200);

    render(false);
    pageSnapshots.write(JSON.stringify([scope, 'group-repulsion']), 900);
    render();
    expect(slider().value).toBe('220');
    expect(actual()).toBe(900);
  } finally {
    act(() => root.unmount());
    host.remove();
    pageSnapshots.flush();
    vi.useRealTimers();
  }
});

it('节点滑动条使用平方根刻度，群友和群聊模式的计数和上限都包含自己', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  class BuildWorker {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    command: Extract<GraphSimulationCommand, { type: 'build' | 'build-groups' }> | undefined;
    terminate = vi.fn();
    postMessage(command: GraphSimulationCommand) {
      if (command.type !== 'build' && command.type !== 'build-groups')
        throw new Error('预期后台建图');
      this.command = command;
      pending.push(this);
    }
    complete() {
      const command = this.command!;
      this.onmessage?.({
        data:
          command.type === 'build'
            ? { type: 'built', graph: buildCompactPeopleGraph(command.data, command.settings) }
            : { type: 'built-groups', graph: buildGroups(command.data, command.settings) },
      });
    }
  }
  const pending: BuildWorker[] = [];
  vi.stubGlobal('Worker', BuildWorker);
  vi.useFakeTimers();
  query.isLoading = false;
  query.data = {
    selfUin: '',
    nodes: Array.from({ length: 1600 }, (_, i) => ({
      uid: `u${i}`,
      uin: '',
      nick: `成员${i}`,
      card: '',
      groupCount: 2,
      groupCodes: ['g0', `g${i + 1}`],
      intimacy: 0,
      isFriend: i % 4 === 0,
    })),
    groups: Array.from({ length: 1601 }, (_, i) => ({
      code: `g${i}`,
      name: `群${i}`,
      memberCount: i === 0 ? 1600 : 1,
      sharedCount: i === 0 ? 1600 : 1,
      myLevel: 0,
    })),
    scannedGroups: 1601,
    builtAt: 0,
  };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const slider = () => host.querySelector<HTMLInputElement>('input[aria-label="节点数量"]')!;
  const expectCount = (count: number, max: number) => {
    expect(renderedGraphs.at(-1)!.nodes).toHaveLength(count);
    expect(host.querySelector('.weq-graph-overlay-stat')?.textContent).toContain(`${count} 节点`);
    expect(slider().closest('label')?.textContent).toContain(`${count} / ${max}`);
    expect(slider().getAttribute('aria-valuetext')).toBe(`${count} 个节点，最多 ${max} 个`);
  };
  const commit = () => act(() => vi.advanceTimersByTime(140));
  const moveThumb = (fraction: number) => {
    const input = slider();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        input,
        String(Number(input.max) * fraction),
      );
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    commit();
  };
  try {
    act(() => root.render(h(RelationGraphView)));
    act(() => host.querySelector<HTMLButtonElement>('.weq-relhome-cta')!.click());
    expectCount(100, 1601);
    expect(slider().valueAsNumber).toBeCloseTo(Math.sqrt(99 / 1600));
    act(() => host.querySelector<HTMLButtonElement>('[title="群聊网络"]')!.click());
    expectCount(100, 1602);
    act(() => host.querySelector<HTMLButtonElement>('[title="群友圈子"]')!.click());
    moveThumb(0.125);
    expectCount(26, 1601);
    moveThumb(0.5);
    act(() => pending.at(-1)!.complete());
    expectCount(401, 1601);
    moveThumb(1);
    expect(host.querySelector('[role="status"]')?.textContent).toBe('正在生成群友圈子…');
    expect(renderedGraphs.at(-1)!.nodes).toHaveLength(401);
    act(() => pending.at(-1)!.complete());
    expectCount(1601, 1601);
    expect(renderedGraphs.at(-1)).toHaveProperty('topology');
    moveThumb(0);
    expectCount(1, 1601);
    expect(renderedGraphs.at(-1)!.nodes[0].kind).toBe('self');
    moveThumb(1);
    moveThumb(0);
    expect(pending.at(-1)!.terminate).toHaveBeenCalledOnce();
    act(() => pending.at(-1)!.complete());
    expectCount(1, 1601);
    act(() =>
      slider().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })),
    );
    commit();
    expectCount(2, 1601);

    const friendsOnly = [...host.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === '仅显示好友',
    )!;
    act(() => friendsOnly.click());
    expectCount(2, 401);
    moveThumb(1);
    act(() => pending.at(-1)!.complete());
    expectCount(401, 401);
    expect(renderedGraphs.at(-1)!.nodes.every((node) => node.isFriend)).toBe(true);

    act(() => host.querySelector<HTMLButtonElement>('[title="群聊网络"]')!.click());
    act(() => pending.at(-1)!.complete());
    moveThumb(1);
    act(() => pending.at(-1)!.complete());
    expectCount(1602, 1602);
    moveThumb(0);
    expectCount(1, 1602);
    expect(renderedGraphs.at(-1)!.nodes[0].kind).toBe('self');
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  }
});

it('两张图各自记住悬停简介开关，切换时保留图谱和备注名', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  query.isLoading = false;
  query.data = {
    selfUin: '',
    nodes: [
      {
        uid: 'u_named',
        uin: '',
        nick: '原昵称',
        remark: '我的备注',
        card: '',
        groupCount: 2,
        groupCodes: ['g1', 'g2'],
        intimacy: 0,
        isFriend: true,
      },
    ],
    groups: [
      {
        code: 'g1',
        name: '原群名',
        remark: '我的群备注',
        memberCount: 12,
        sharedCount: 1,
        myLevel: 0,
      },
    ],
    scannedGroups: 2,
    builtAt: 0,
  };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const scope = 'graph-account-source';
  pageSnapshots.write(JSON.stringify([scope, 'show-remarks']), false);
  pageSnapshots.write(JSON.stringify([scope, 'show-group-remarks']), false);
  const render = (visible = true) =>
    act(() => root.render(h(PageSnapshots, { scope }, visible ? h(RelationGraphView) : null)));
  const hoverToggle = () =>
    [...host.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === '悬停显示简介',
    )!;
  try {
    render();
    act(() => host.querySelector<HTMLButtonElement>('.weq-relhome-cta')!.click());
    const graph = renderedGraphs.at(-1);
    expect(hoverToggle().getAttribute('aria-checked')).toBe('true');
    expect(host.querySelector('[data-kind="person"]')?.textContent).toBe('我的备注');
    act(() => hoverToggle().click());
    expect(hoverToggle().getAttribute('aria-checked')).toBe('false');
    expect(host.querySelector('[data-kind="person"]')?.textContent).toBe('我的备注');
    expect(renderedGraphs.at(-1)).toBe(graph);
    expect(
      [...host.querySelectorAll('.weq-graph-controls .weq-graph-col-label')].map(
        (node) => node.textContent,
      ),
    ).toEqual(['范围', '显示与权重', '筛选']);
    pageSnapshots.flush();
    render(false);
    render();
    expect(hoverToggle().getAttribute('aria-checked')).toBe('false');
    expect(renderedGraphs.at(-1)).toBe(graph);
    query.data = { ...query.data, builtAt: 1 };
    render();
    expect(renderedGraphs.at(-1)).not.toBe(graph);

    act(() => host.querySelector<HTMLButtonElement>('[title="群聊网络"]')!.click());
    const groups = renderedGraphs.at(-1);
    expect(hoverToggle().getAttribute('aria-checked')).toBe('true');
    expect(host.querySelector('[data-kind="group"]')?.textContent).toBe('我的群备注');
    act(() => hoverToggle().click());
    expect(hoverToggle().getAttribute('aria-checked')).toBe('false');
    expect(host.querySelector('[data-kind="group"]')?.textContent).toBe('我的群备注');
    expect(renderedGraphs.at(-1)).toBe(groups);
  } finally {
    act(() => root.unmount());
    host.remove();
    pageSnapshots.flush();
  }
});

it.each([false, true])('首页和图谱共用群成员刷新，更新时保留原结果，图谱=%s', (entered) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  query.isLoading = false;
  query.data = { selfUin: '', nodes: [], groups: [], scannedGroups: 0, builtAt: 0 };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() => root.render(h(RelationGraphView)));
    if (entered) {
      act(() => host.querySelector<HTMLButtonElement>('.weq-relhome-cta')!.click());
      const slider = host.querySelector<HTMLInputElement>('input[aria-label="节点数量"]')!;
      expect(slider.disabled).toBe(true);
      expect(slider.closest('label')?.textContent).toContain('1 / 1');
      expect(host.querySelector('.weq-graph-overlay-stat')?.textContent).toContain('1 节点');
    }
    const button = host.querySelector<HTMLButtonElement>('[title="更新全部群成员并重新计算"]')!;
    act(() => button.click());
    expect(memberRefresh.refresh).toHaveBeenCalledTimes(1);
    memberRefresh.refreshing = true;
    act(() => root.render(h(RelationGraphView)));
    expect(button.disabled).toBe(false);
    act(() => button.click());
    expect(memberRefresh.refresh).toHaveBeenCalledTimes(2);
    expect(host.querySelector(entered ? '.weq-graph-stage' : '.weq-relhome-stats')).not.toBeNull();
    expect(host.textContent).not.toContain('正在读取群交集图谱');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('扫描时可先更新成员，扫描完成后可进入图谱并主动返回', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  query.data = undefined;
  query.isLoading = true;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = () => act(() => root.render(h(RelationGraphView)));
  try {
    render();
    expect(host.querySelector('.weq-relhome')).not.toBeNull();
    expect(host.querySelector('.weq-graph-stage')).toBeNull();
    expect(host.querySelector('.weq-relhome-title')?.textContent).toBe('好友、群友分析');
    expect(host.querySelector('.weq-relhome-sub')?.textContent).toBe(
      '只读群成员名单，分析哪些圈子其实是一拨人。',
    );
    expect(host.querySelector('.weq-relhome-cta')?.textContent).toBe('正在扫描群成员……');
    expect(host.querySelector<HTMLButtonElement>('.weq-relhome-cta')?.disabled).toBe(true);
    act(() => host.querySelector<HTMLButtonElement>('.weq-relhome-refresh')!.click());
    expect(memberRefresh.refresh).toHaveBeenCalledTimes(1);
    query.data = {
      selfUin: '10001',
      nodes: [
        {
          uid: 'u_fixture',
          uin: '10002',
          nick: '合成群友',
          card: '',
          groupCount: 2,
          groupCodes: ['20001', '20002'],
          intimacy: 0,
          isFriend: true,
        },
      ],
      groups: [],
      scannedGroups: 2,
      builtAt: 0,
    };
    query.isLoading = false;
    render();
    expect(host.querySelector('.weq-relhome')).not.toBeNull();
    act(() => host.querySelector<HTMLButtonElement>('.weq-relhome-cta')!.click());
    expect(host.querySelector('[data-testid="graph-canvas"]')).not.toBeNull();
    expect(host.querySelector('.weq-relhome')).toBeNull();
    expect(host.querySelector('.weq-graph-col-rank')).toBeNull();
    expect(host.textContent).not.toContain('排行榜');
    act(() => host.querySelector<HTMLButtonElement>('[title="回到群交集首页"]')!.click());
    expect(host.querySelector('.weq-relhome')).not.toBeNull();
    act(() => host.querySelector<HTMLButtonElement>('.weq-relhome-cta')!.click());
    expect(host.querySelector('[data-testid="graph-canvas"]')).not.toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('单击群友或群头像直接打开旁边的标准名片，不再显示右上角信息卡', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  query.isLoading = false;
  query.data = {
    selfUin: '10001',
    nodes: [
      {
        uid: 'u_fixture',
        uin: '10002',
        nick: '合成群友',
        card: '群内名称',
        groupCount: 2,
        groupCodes: ['20001', '20002'],
        intimacy: 0,
        isFriend: true,
      },
    ],
    groups: [{ code: '20001', name: '合成群聊', memberCount: 12, sharedCount: 1, myLevel: 3 }],
    scannedGroups: 2,
    builtAt: 0,
  };
  const onOpenMember = vi.fn();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const click = (selector: string) =>
    act(() => host.querySelector<HTMLButtonElement>(selector)!.click());
  try {
    act(() => root.render(h(RelationGraphView, { onOpenMember })));
    click('.weq-relhome-cta');
    click('[data-kind="person"]');
    expect(onOpenMember).toHaveBeenCalledWith(query.data.nodes[0], { x: 320, y: 240 });
    expect(host.querySelector('.weq-graph-detail')).toBeNull();
    click('[title="群聊网络"]');
    click('[data-kind="group"]');
    const card = host.querySelector('[data-testid="group-profile"]');
    expect(card?.textContent).toContain('合成群聊');
    expect(card?.getAttribute('data-anchor-left')).toBe('320px');
    expect(card?.getAttribute('data-anchor-top')).toBe('240px');
    expect(host.querySelector('.weq-graph-detail')).toBeNull();
    click('[data-testid="group-profile"] button');
    expect(host.querySelector('[data-testid="group-profile"]')).toBeNull();
    click('[data-kind="group"]');
    click('[title="群友圈子"]');
    expect(host.querySelector('[data-testid="group-profile"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('重合图支持直接选群过滤、切换黑白名单并清理被滤掉的群对卡片', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  query.isLoading = false;
  query.data = {
    selfUin: '10001',
    nodes: [
      {
        uid: 'u_1',
        uin: '10002',
        nick: '甲',
        card: '',
        groupCount: 2,
        groupCodes: ['g1', 'g2'],
        intimacy: 0,
        isFriend: true,
      },
      {
        uid: 'u_2',
        uin: '10003',
        nick: '乙',
        card: '',
        groupCount: 2,
        groupCodes: ['g1', 'g2'],
        intimacy: 0,
        isFriend: true,
      },
      {
        uid: 'u_3',
        uin: '10004',
        nick: '丙',
        card: '',
        groupCount: 2,
        groupCodes: ['g1', 'g2'],
        intimacy: 0,
        isFriend: true,
      },
      {
        uid: 'u_4',
        uin: '10005',
        nick: '丁',
        card: '',
        groupCount: 2,
        groupCodes: ['g1', 'g3'],
        intimacy: 0,
        isFriend: false,
      },
    ],
    groups: [
      { code: 'g1', name: '甲群', memberCount: 4, sharedCount: 4, myLevel: 1 },
      { code: 'g2', name: '乙群', memberCount: 3, sharedCount: 3, myLevel: 1 },
      { code: 'g3', name: '丙群', memberCount: 1, sharedCount: 1, myLevel: 1 },
    ],
    scannedGroups: 3,
    builtAt: 1,
  };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const click = (selector: string, scope: ParentNode = host) =>
    act(() => scope.querySelector<HTMLButtonElement>(selector)!.click());
  const pickRow = (name: string) => {
    const row = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('.weq-grouppick-row'),
    ).find((button) => button.textContent?.includes(name));
    expect(row).toBeDefined();
    act(() => row!.click());
  };
  try {
    act(() => root.render(h(RelationGraphView)));
    click('.weq-relhome-cta');
    click('[title="重叠矩阵"]');
    expect(host.querySelector('.weq-graph-overlay-stat')?.textContent).toContain('3 个群');
    expect(host.querySelector('.weq-graph-pick-btn')?.textContent).toContain('全部群聊参与计算');

    // 先打开甲群 ↔ 乙群的群对卡片，随后通过直接点击「全部群聊参与计算」把乙群排除。
    click('.weq-ov-matrix-cell:not(.is-empty)');
    expect(host.querySelector('.weq-ov-paircard')).not.toBeNull();

    click('.weq-graph-pick-btn');
    pickRow('甲群');
    pickRow('丙群');
    click('[data-weq-dialog-confirm]', document.body);

    expect(host.querySelector('[title="白名单"]')?.classList.contains('is-active')).toBe(true);
    expect(host.querySelector('.weq-graph-pick-btn')?.textContent).toContain('选择群聊');
    expect(host.querySelector('.weq-graph-pick-count')?.textContent).toBe('2');
    expect(host.querySelector('.weq-graph-overlay-stat')?.textContent).toContain('2 个群');
    expect(host.querySelector('.weq-ov-paircard')).toBeNull();

    // 在重合图内直接切换到黑名单：排除甲群、丙群，仅剩乙群。
    click('[title="黑名单"]');
    expect(host.querySelector('.weq-graph-overlay-stat')?.textContent).toContain('1 个群');

    // 清空选择并确认后自动恢复为全部群聊。
    click('.weq-graph-pick-btn');
    pickRow('甲群');
    pickRow('丙群');
    click('[data-weq-dialog-confirm]', document.body);
    expect(host.querySelector('[title="全部"]')?.classList.contains('is-active')).toBe(true);
    expect(host.querySelector('.weq-graph-pick-btn')?.textContent).toContain('全部群聊参与计算');
    expect(host.querySelector('.weq-graph-overlay-stat')?.textContent).toContain('3 个群');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
