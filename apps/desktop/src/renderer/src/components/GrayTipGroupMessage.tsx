import { TipGroupElementType } from '@weq/codec';
import type { Conversation, Message, User } from '../im-template/template/types';
import { displayUserName } from '../im-template/template/user';
import { SELF_LABEL, selfIdentityValues } from '../lib/selfIdentity';
import { GrayTipPerson } from './GrayTipPerson';

interface GrayTipGroupMessageProps {
  element: {
    type: 'grayTipGroup';
    data?: {
      groupTipType?: number;
      user1Nick?: string;
      user1Uid?: string;
      user1GroupNick?: string;
      user2Nick?: string;
      user2Uid?: string;
      user2GroupNick?: string;
      groupTipGroupName?: string;
      muteInfo?: {
        operator?: { uid?: string };
        mutedUser?: { uid?: string; groupNick?: string };
        timestamp?: bigint;
        duration?: number;
      };
    };
  };
  conversation?: Conversation;
  message?: Message;
  user?: User;
}

function formatMuteDuration(seconds: number): string {
  if (seconds === 0) return '';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);

  if (days > 0) return `${days} 天`;
  if (hours > 0) return `${hours} 小时`;
  return `${minutes} 分钟`;
}

/** 灰条外壳，所有分支共用同一套居中样式。 */
function Tip({ children }: { children: React.ReactNode }) {
  return <div className="weq-graytip text-center text-xs py-2">{children}</div>;
}

function Name({ children }: { children: React.ReactNode }) {
  return <span className="weq-graytip-accent">{children}</span>;
}

export function GrayTipGroupMessage({
  element,
  conversation,
  message,
  user,
}: GrayTipGroupMessageProps) {
  const {
    groupTipType,
    user1Nick,
    user1Uid,
    user1GroupNick,
    user2Nick,
    user2Uid,
    user2GroupNick,
    groupTipGroupName,
    muteInfo,
  } = element.data || {};
  const user1Display = user1GroupNick || user1Nick;
  const user2Display = user2GroupNick || user2Nick;
  const person = (identity: string | undefined, name: string | undefined, alias?: string) => (
    <GrayTipPerson
      identities={[identity, alias]}
      name={name ?? ''}
      conversation={conversation}
      message={message}
      user={user}
    />
  );

  function memberName(identity?: string) {
    if (!identity) return undefined;
    const matches = (member?: User) =>
      member &&
      (member.id === identity || member.identityValue === identity || member.uid === identity);
    const member =
      (conversation?.type === 'group' ? conversation.members.find(matches) : undefined) ??
      (matches(message?.sender) ? message?.sender : undefined);
    return member ? displayUserName(member) : undefined;
  }

  switch (groupTipType) {
    case TipGroupElementType.KMEMBERADD: {
      const newMemberName = user1Display || memberName(user1Uid) || user1Uid;
      if (!newMemberName) return null;
      const operatorUid = user2Uid?.trim();
      const operatorName = user2Display || memberName(operatorUid) || operatorUid;
      return (
        <Tip>
          {person(user1Uid, newMemberName)}
          <span className="px-1">加入了群聊</span>
          {operatorUid && operatorUid !== user1Uid?.trim() ? (
            <>
              <span>（</span>
              {person(operatorUid, operatorName)}
              <span>审核通过）</span>
            </>
          ) : null}
        </Tip>
      );
    }

    case TipGroupElementType.KDISBANDED:
      return (
        <Tip>
          <span>该群已被群主解散</span>
        </Tip>
      );

    // 此提示面向被移出的本账号。
    case TipGroupElementType.KQUITTE: {
      const operatorName = user1Display || memberName(user1Uid) || user1Uid;
      if (!operatorName) return null;
      return (
        <Tip>
          {person(user1Uid, operatorName)}
          <span className="pl-1">已将</span>
          {user ? (
            <GrayTipPerson
              identities={selfIdentityValues(user)}
              name={SELF_LABEL}
              conversation={conversation}
              user={user}
            />
          ) : (
            SELF_LABEL
          )}
          <span className="pr-1">移出群聊</span>
        </Tip>
      );
    }

    case TipGroupElementType.KCREATED:
      return (
        <Tip>
          {user1Display ? person(user1Uid, user1Display) : null}
          <span className="px-1">创建了群聊{groupTipGroupName ? ` ${groupTipGroupName}` : ''}</span>
        </Tip>
      );

    case TipGroupElementType.KGROUPNAMEMODIFIED:
      return (
        <Tip>
          {user1Display ? person(user1Uid, user1Display) : null}
          <span className="px-1">修改群名为</span>
          <Name>{groupTipGroupName || '新群名'}</Name>
        </Tip>
      );

    case TipGroupElementType.KBLOCK:
    case TipGroupElementType.KUNBLOCK: {
      const action = groupTipType === TipGroupElementType.KBLOCK ? '加入了黑名单' : '移出了黑名单';
      return (
        <Tip>
          {user1Display ? person(user1Uid, user1Display) : null}
          <span className="px-1">将</span>
          {person(user2Uid, user2Display || '某成员')}
          <span className="px-1">{action}</span>
        </Tip>
      );
    }

    // 禁言。操作者 / 被禁言者都在 muteInfo 里，duration=0 表示解除。
    case TipGroupElementType.KSHUTUP: {
      if (!muteInfo) return null;
      const duration = muteInfo.duration || 0;
      const operatorUid = muteInfo.operator?.uid?.trim() || user1Uid?.trim();
      const operatorNick = memberName(operatorUid) || user1Display || operatorUid;

      const targetUid = muteInfo.mutedUser?.uid?.trim() || user2Uid?.trim();
      const targetNick =
        muteInfo.mutedUser?.groupNick?.trim() || memberName(targetUid) || user2Display?.trim();

      if (!targetUid && !targetNick) {
        return (
          <Tip>
            {person(operatorUid, operatorNick, user1Uid)}
            <span> {duration > 0 ? '开启' : '关闭'}了全员禁言</span>
          </Tip>
        );
      }
      return duration > 0 ? (
        <Tip>
          {person(targetUid, targetNick || '某成员', user2Uid)}
          <span> 被 </span>
          {person(operatorUid, operatorNick, user1Uid)}
          <span>
            {' '}
            禁言了{' '}
            <span className="weq-number weq-number-inherit">{formatMuteDuration(duration)}</span>
          </span>
        </Tip>
      ) : (
        <Tip>
          {person(operatorUid, operatorNick, user1Uid)}
          <span> 结束了 </span>
          {person(targetUid, targetNick || '某成员', user2Uid)}
          <span> 的禁言</span>
        </Tip>
      );
    }

    case TipGroupElementType.KBERECYCLED:
      return (
        <Tip>
          <span>该群因违规被回收</span>
        </Tip>
      );

    case TipGroupElementType.KDISBANDORBERECYCLED:
      return (
        <Tip>
          <span>该群已被解散或回收</span>
        </Tip>
      );

    default:
      return null;
  }
}
