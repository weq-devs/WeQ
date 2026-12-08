import '../styles/group-message-badge.css';
import { pickGroupTitle, resolveTitleDisplayPolicy } from '../lib/groupTitleDisplay';

export interface GroupBadgeMember {
  role?: string;
  customTitle?: string | null;
  levelName?: string | null;
  memberLevel?: number;
  /** `group_member3.64022`：QQ 的头衔展示配置，缺省按自动策略。 */
  titleDisplay?: number | null;
}

export function GroupMessageBadge({
  member,
  showLevel = true,
  showTitle = true,
}: {
  member: GroupBadgeMember;
  showLevel?: boolean;
  showTitle?: boolean;
}) {
  const picked = pickGroupTitle({
    policy: resolveTitleDisplayPolicy(member.titleDisplay),
    role: member.role,
    customTitle: member.customTitle,
    levelName: member.levelName,
    memberLevel: member.memberLevel,
    showTitle,
    showLevel,
  });
  // 等级文字与头衔两路独立：等级开关关掉时不画数字，但策略仍可退回等级头衔。
  const level =
    showLevel &&
    member.memberLevel !== undefined &&
    Number.isSafeInteger(member.memberLevel) &&
    member.memberLevel >= 0
      ? `Lv${member.memberLevel}`
      : '';
  const title = picked?.text ?? '';
  if (!title && !level) return null;
  // 被策略选中的头衔才决定配色；没有头衔时等级用中性色。
  const tone = title ? (picked?.tone ?? 'neutral') : 'neutral';
  const customTitleVisible = showTitle && title === (member.customTitle?.trim() ?? '');
  const text = level && title && level !== title ? `${level} · ${title}` : title || level;
  return (
    <small
      className={`member-badge ${tone}`}
      title={text}
      data-privacy-title={(showTitle && customTitleVisible) || undefined}
    >
      {level ? <span className="weq-number weq-number-inherit">{level}</span> : null}
      {title && title !== level ? (
        <>
          {level ? ' · ' : null}
          <span data-privacy-sensitive={(showTitle && customTitleVisible) || undefined}>
            {title}
          </span>
        </>
      ) : null}
    </small>
  );
}
