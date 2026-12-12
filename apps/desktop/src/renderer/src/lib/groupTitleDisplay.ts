/**
 * 群成员头衔展示策略 —— 解释 `group_member3.64022`。
 *
 * 这一列是 QQ 自己「此人在群内显示哪类头衔」的配置，实测到的取值分三段：
 *
 *  - **身份段 `3xx`**：指名显示某一类，**忽略专属头衔**
 *      - `300` 群主（真实群主，手选「群主」）
 *      - `301` 管理员（手选「管理员」）
 *      - `332` 班主任 / `333` 老师 / `334` 家长 / `335` 学生（校园群身份）
 *      - 其余 `3xx` 未识别，行为等同「只显示等级头衔」
 *  - **自动段 `10xxx`**（默认值 `10315`）：专属 > 群主/管理员 > 等级
 *  - **缺失 / 其它未预期值**：同样按自动处理
 *
 * 设计约束：
 *  - 只在渲染层解释原始数字，`packages/db` / `packages/service` 只负责搬运；
 *  - 拿不到该值（在线成员列表、旧库、历史快照）时一律走自动，方向是安全的：
 *    宁可多显示专属头衔，也不会错误地吞掉一个真实群主的身份；
 *  - 「设置 → 群消息发送者」里的两个开关（头衔 / 等级）优先级最高，先按开关
 *    把不可用的类别滤掉，再按本策略挑一个。
 */

export type TitleDisplayPolicy =
  | { source: 'auto' }
  | { source: 'role'; role: 'owner' | 'admin' }
  | { source: 'identity'; label: string }
  | { source: 'level' };

/** 校园身份标签；其余未识别的 `3xx` 不编造文案，直接落到等级。 */
const IDENTITY_LABELS: Readonly<Record<number, string>> = {
  332: '班主任',
  333: '老师',
  334: '家长',
  335: '学生',
};

/** 身份段：`300`–`999`。`10xxx` 的默认值落在自动段。 */
const IDENTITY_MIN = 300;
const IDENTITY_MAX = 999;

export function resolveTitleDisplayPolicy(raw?: number | null): TitleDisplayPolicy {
  if (raw === null || raw === undefined || !Number.isInteger(raw)) return { source: 'auto' };
  if (raw < IDENTITY_MIN || raw > IDENTITY_MAX) return { source: 'auto' };
  if (raw === 300) return { source: 'role', role: 'owner' };
  if (raw === 301) return { source: 'role', role: 'admin' };
  const label = IDENTITY_LABELS[raw];
  return label ? { source: 'identity', label } : { source: 'level' };
}

export type TitleTone = 'owner' | 'admin' | 'custom-title' | 'identity' | 'neutral';

export interface GroupBadgeToneInput {
  policy: TitleDisplayPolicy;
  role?: string | null;
  customTitle?: string | null;
  showTitle: boolean;
}

/**
 * 徽标配色只取决于成员身份，其次是专属头衔，与最终展示的头衔／等级文字无关。
 * 仅在显式关闭「头衔或身份」展示开关（`showTitle = false`）时退回中性色，避免泄露身份。
 */
export function resolveGroupBadgeTone(input: GroupBadgeToneInput): TitleTone {
  if (!input.showTitle) return 'neutral';
  const role = input.role === 'owner' || input.role === 'admin' ? input.role : '';
  if (role) return role;
  if (input.policy.source === 'role') return input.policy.role;
  if (input.policy.source === 'identity') return 'identity';
  if (input.customTitle?.trim()) return 'custom-title';
  return 'neutral';
}

export interface GroupTitleInput {
  policy: TitleDisplayPolicy;
  role?: string | null;
  customTitle?: string | null;
  levelName?: string | null;
  memberLevel?: number;
  showTitle: boolean;
  showLevel: boolean;
  /** 成员列表已单独渲染「群主／管理员」身份徽标时跳过重复角色文字，但保留身份配色。 */
  omitRoleTitle?: boolean;
}

export interface GroupTitleResult {
  text: string;
  tone: TitleTone;
}

/**
 * 按策略与显示开关挑出唯一要显示的头衔。返回 `null` 表示这一格什么都不显示。
 *
 * 开关语义（与「设置 → 群消息发送者」一致）：
 *  - `showTitle = false`：身份、角色、专属头衔都不显示；
 *  - `showLevel = false`：等级头衔不显示；
 *  - 两个都关 = 不显示。
 */
export function pickGroupTitle(input: GroupTitleInput): GroupTitleResult | null {
  const { policy, showTitle, showLevel, omitRoleTitle = false } = input;
  const customTitle = input.customTitle?.trim() ?? '';
  const levelName = showLevel ? (input.levelName?.trim() ?? '') : '';
  const role = input.role === 'owner' || input.role === 'admin' ? input.role : '';
  const roleTitle = role === 'owner' ? '群主' : role === 'admin' ? '管理员' : '';

  if (!showTitle && !showLevel) return null;

  const tone = resolveGroupBadgeTone({
    policy,
    role: input.role,
    customTitle: input.customTitle,
    showTitle,
  });

  switch (policy.source) {
    case 'role': {
      const text = policy.role === 'owner' ? '群主' : '管理员';
      if (showTitle && !omitRoleTitle) return { text, tone };
      return levelName ? { text: levelName, tone } : null;
    }
    case 'identity':
      if (showTitle) return { text: policy.label, tone };
      return levelName ? { text: levelName, tone } : null;
    case 'level':
      return levelName ? { text: levelName, tone } : null;
    default:
      if (showTitle) {
        if (customTitle) return { text: customTitle, tone };
        if (roleTitle && !omitRoleTitle) return { text: roleTitle, tone };
      }
      return levelName ? { text: levelName, tone } : null;
  }
}
