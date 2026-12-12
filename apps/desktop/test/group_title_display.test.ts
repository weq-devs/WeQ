import { describe, expect, it } from 'vitest';
import {
  pickGroupTitle,
  resolveGroupBadgeTone,
  resolveTitleDisplayPolicy,
  type GroupTitleInput,
} from '../src/renderer/src/lib/groupTitleDisplay';

const base: GroupTitleInput = {
  policy: { source: 'auto' },
  role: 'member',
  customTitle: '',
  levelName: 'Lv1',
  showTitle: true,
  showLevel: true,
};

describe('resolveTitleDisplayPolicy（64022 → 展示策略）', () => {
  it('身份段：300/301 强制角色，332–335 是校园身份', () => {
    expect(resolveTitleDisplayPolicy(300)).toEqual({ source: 'role', role: 'owner' });
    expect(resolveTitleDisplayPolicy(301)).toEqual({ source: 'role', role: 'admin' });
    expect(resolveTitleDisplayPolicy(332)).toEqual({ source: 'identity', label: '班主任' });
    expect(resolveTitleDisplayPolicy(333)).toEqual({ source: 'identity', label: '老师' });
    expect(resolveTitleDisplayPolicy(334)).toEqual({ source: 'identity', label: '家长' });
    expect(resolveTitleDisplayPolicy(335)).toEqual({ source: 'identity', label: '学生' });
  });

  it('其余 3xx 未识别，只显示等级', () => {
    for (const value of [304, 305, 306, 307, 310, 315, 316])
      expect(resolveTitleDisplayPolicy(value)).toEqual({ source: 'level' });
    // 非整数不可能是真实取值，按未预期值走自动，避免把异常数据当成「强制等级」。
    expect(resolveTitleDisplayPolicy(333.5)).toEqual({ source: 'auto' });
  });

  it('10000 以上与缺失值走自动，顺序是 专属 > 角色 > 等级', () => {
    expect(resolveTitleDisplayPolicy(10315)).toEqual({ source: 'auto' });
    expect(resolveTitleDisplayPolicy(10303)).toEqual({ source: 'auto' });
    expect(resolveTitleDisplayPolicy(null)).toEqual({ source: 'auto' });
    expect(resolveTitleDisplayPolicy(undefined)).toEqual({ source: 'auto' });
    expect(resolveTitleDisplayPolicy(0)).toEqual({ source: 'auto' });
    expect(resolveTitleDisplayPolicy(Number.NaN)).toEqual({ source: 'auto' });
  });
});

describe('pickGroupTitle（策略 × 显示开关）', () => {
  it('自动段：专属优先于角色与等级，角色配色跟随身份', () => {
    expect(pickGroupTitle({ ...base, role: 'owner', customTitle: '组长' })).toEqual({
      text: '组长',
      tone: 'owner',
    });
    expect(pickGroupTitle({ ...base, role: 'admin', customTitle: '值班' })).toEqual({
      text: '值班',
      tone: 'admin',
    });
    expect(pickGroupTitle({ ...base, customTitle: '热心同学' })).toEqual({
      text: '热心同学',
      tone: 'custom-title',
    });
    expect(pickGroupTitle({ ...base, role: 'owner' })).toEqual({ text: '群主', tone: 'owner' });
    expect(pickGroupTitle({ ...base, role: 'admin' })).toEqual({
      text: '管理员',
      tone: 'admin',
    });
    expect(pickGroupTitle(base)).toEqual({ text: 'Lv1', tone: 'neutral' });
  });

  it('300/301 忽略专属头衔', () => {
    expect(
      pickGroupTitle({ ...base, policy: resolveTitleDisplayPolicy(300), customTitle: '组长' }),
    ).toEqual({ text: '群主', tone: 'owner' });
    expect(
      pickGroupTitle({ ...base, policy: resolveTitleDisplayPolicy(301), customTitle: '组长' }),
    ).toEqual({ text: '管理员', tone: 'admin' });
  });

  it('332–335 显示身份并忽略专属头衔', () => {
    for (const [value, label] of [
      [332, '班主任'],
      [333, '老师'],
      [334, '家长'],
      [335, '学生'],
    ] as const)
      expect(
        pickGroupTitle({ ...base, policy: resolveTitleDisplayPolicy(value), customTitle: '专属' }),
      ).toEqual({ text: label, tone: 'identity' });
  });

  it('315 这类未识别 3xx 只显示等级，无视专属头衔文案，但配色仍按身份 > 专属头衔', () => {
    expect(
      pickGroupTitle({ ...base, policy: resolveTitleDisplayPolicy(315), customTitle: '装逼卫士' }),
    ).toEqual({ text: 'Lv1', tone: 'custom-title' });
    expect(pickGroupTitle({ ...base, policy: resolveTitleDisplayPolicy(315) })).toEqual({
      text: 'Lv1',
      tone: 'neutral',
    });
    expect(
      pickGroupTitle({
        ...base,
        role: 'owner',
        policy: resolveTitleDisplayPolicy(315),
        levelName: '潜水',
      }),
    ).toEqual({ text: '潜水', tone: 'owner' });
    expect(
      pickGroupTitle({
        ...base,
        role: 'admin',
        policy: resolveTitleDisplayPolicy(315),
        customTitle: '值班',
        levelName: '潜水',
      }),
    ).toEqual({ text: '潜水', tone: 'admin' });
    expect(
      pickGroupTitle({
        ...base,
        role: 'admin',
        policy: resolveTitleDisplayPolicy(333),
        customTitle: '讲师',
      }),
    ).toEqual({ text: '老师', tone: 'admin' });
    expect(
      resolveGroupBadgeTone({
        policy: resolveTitleDisplayPolicy(315),
        role: 'owner',
        customTitle: '',
        showTitle: true,
      }),
    ).toBe('owner');
  });

  it('omitRoleTitle 会跳过重复角色文字，但保留成员身份配色', () => {
    expect(
      pickGroupTitle({
        ...base,
        role: 'admin',
        levelName: '活跃成员',
        omitRoleTitle: true,
      }),
    ).toEqual({ text: '活跃成员', tone: 'admin' });
    expect(
      pickGroupTitle({
        ...base,
        role: 'owner',
        customTitle: '项目组长',
        omitRoleTitle: true,
      }),
    ).toEqual({ text: '项目组长', tone: 'owner' });
  });

  it('关掉头衔后身份 / 角色退回等级；关掉等级后只留身份', () => {
    expect(
      pickGroupTitle({
        ...base,
        policy: resolveTitleDisplayPolicy(300),
        showTitle: false,
      }),
    ).toEqual({ text: 'Lv1', tone: 'neutral' });
    expect(
      pickGroupTitle({
        ...base,
        policy: resolveTitleDisplayPolicy(333),
        showTitle: false,
      }),
    ).toEqual({ text: 'Lv1', tone: 'neutral' });
    expect(
      pickGroupTitle({
        ...base,
        policy: resolveTitleDisplayPolicy(333),
        showLevel: false,
      }),
    ).toEqual({ text: '老师', tone: 'identity' });
    expect(
      pickGroupTitle({ ...base, policy: resolveTitleDisplayPolicy(315), showLevel: false }),
    ).toBeNull();
  });

  it('两个开关都关就不显示；没有等级名时只保留身份', () => {
    expect(pickGroupTitle({ ...base, showTitle: false, showLevel: false })).toBeNull();
    expect(
      pickGroupTitle({
        ...base,
        policy: resolveTitleDisplayPolicy(335),
        levelName: '',
      }),
    ).toEqual({ text: '学生', tone: 'identity' });
  });
});
