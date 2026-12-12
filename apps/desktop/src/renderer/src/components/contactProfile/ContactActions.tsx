import { NumericText } from '../NumericText';
import { useContext, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertCircle, BarChart3, Eye, Footprints, MessageSquareText } from 'lucide-react';
import { QQSportsDialog } from '../QQSportsDialog';
import { FEATURE_ICONS } from '../../lib/featureIcons.shared';
import {
  ChatNavigationContext,
  GroupSpeechPreviewContext,
  ProfilePreviewSourceContext,
} from '../../lib/chatNavigation';
import { ConversationDirectoryContext } from '../../lib/conversationDirectory';
import { QzoneNavigationContext } from '../../lib/qzoneNavigation';
import { client, trpc } from '../../trpc/client';
import { useQQWriteSession } from '../../hooks/useQQWriteSession';
import { PROFILE_QUERY_OPTIONS, type ProfilePerson } from '../../hooks/useContactCard';
import { MemberAnalyticsDialog } from '../MemberAnalyticsDialog';
import type { AnalysisTarget } from '../../views/analysis/model';

import { EditorDialog } from '../EditorDialog';
import { LoadingIndicator } from '../LoadingIndicator';
import { QQLevel } from '../QQLevel';
import '../../styles/online-person-card.css';

function OnlinePersonCard({ uin, onClose }: { uin: string; onClose: () => void }) {
  const session = useQQWriteSession(`online-profile:${uin}`);
  const query = trpc.account.qqActions.onlinePerson.useQuery(
    { ...session.binding!, uin },
    { enabled: session.available, retry: false },
  );
  const profile = query.data;
  return (
    <EditorDialog title="在线 QQ 资料" width={440} onClose={onClose}>
      {query.isFetching ? (
        <p className="weq-online-person-status" role="status">
          <LoadingIndicator>正在读取资料…</LoadingIndicator>
        </p>
      ) : null}
      {query.error ? (
        <p className="weq-online-person-status" role="alert">
          <AlertCircle size={16} aria-hidden />
          <span>{query.error.message}</span>
        </p>
      ) : null}
      {profile ? (
        <dl className="weq-online-person-fields">
          <div>
            <dt>QQ 号</dt>
            <dd className="weq-number weq-number-inherit">{profile.uin}</dd>
          </div>
          {profile.nickname ? (
            <div>
              <dt>昵称</dt>
              <dd>{profile.nickname}</dd>
            </div>
          ) : null}
          {profile.qid ? (
            <div>
              <dt>QID</dt>
              <dd>{profile.qid}</dd>
            </div>
          ) : null}
          {profile.sign ? (
            <div>
              <dt>签名</dt>
              <dd className="weq-online-person-signature">{profile.sign}</dd>
            </div>
          ) : null}
          {profile.age > 0 ? (
            <div>
              <dt>年龄</dt>
              <dd>
                <NumericText>{profile.age}</NumericText>
              </dd>
            </div>
          ) : null}
          {profile.sex !== 'unknown' ? (
            <div>
              <dt>性别</dt>
              <dd>{profile.sex === 'male' ? '男' : '女'}</dd>
            </div>
          ) : null}
          {profile.level > 0 ? (
            <div>
              <dt>QQ 等级</dt>
              <dd>
                <QQLevel level={profile.level} />
              </dd>
            </div>
          ) : null}
          {profile.robotCandidate ? (
            <div>
              <dt>账号线索</dt>
              <dd>命中机器人号段</dd>
            </div>
          ) : null}
        </dl>
      ) : null}
    </EditorDialog>
  );
}

/** 名片操作全部常驻，窄窗口内沿用操作区的自动换行。 */
export function ContactActions({
  person,
  onClose,
  onOpenChat,
  onPreviewChat,
  onAnalyze,
  onNavigate,
  groupOnly = false,
  hideGroup = false,
}: {
  person: ProfilePerson;
  onClose?: () => void;
  onOpenChat?: () => void;
  onPreviewChat?: () => void;
  onAnalyze?: (target: AnalysisTarget) => void;
  onNavigate?: (action: () => void) => void;
  groupOnly?: boolean;
  hideGroup?: boolean;
}) {
  const openChat = useContext(ChatNavigationContext);
  const previewSpeech = useContext(GroupSpeechPreviewContext);
  const previewSource = useContext(ProfilePreviewSourceContext);
  const openSpace = useContext(QzoneNavigationContext);
  const directory = useContext(ConversationDirectoryContext);
  const session = useQQWriteSession(`contact-actions:${person.id}`, true);
  const [groupView, setGroupView] = useState<'analysis' | 'online-profile' | null>(null);
  const [sportsOpen, setSportsOpen] = useState(false);
  const uid = person.uid || (person.id.startsWith('u_') ? person.id : '');
  const known =
    directory?.profileConversationExists?.(person) ||
    directory?.real?.some((item) => item.id === person.id);
  const boundary = useQuery({
    queryKey: ['contact-conversation', session.binding, uid],
    queryFn: () =>
      client.account.conversationBoundary.query({ kind: 'c2c', conv: uid, newest: true }),
    enabled:
      !groupOnly &&
      !person.clone &&
      !known &&
      Boolean((onOpenChat || openChat || onPreviewChat) && uid && session.binding),
    ...PROFILE_QUERY_OPTIONS,
  });
  const exists = Boolean(known || boundary.data);
  const resolved = known || boundary.isSuccess;
  const qq =
    !person.clone &&
    ['QQ', 'UIN'].includes(person.identityLabel) &&
    /^[1-9]\d{4,19}$/.test(person.identityValue);
  const group =
    !hideGroup && !person.clone && person.profileContext && uid ? person.profileContext : null;
  function navigate(action: () => void, close = true) {
    const run = () => {
      if (close) onClose?.();
      action();
    };
    if (onNavigate) onNavigate(run);
    else run();
  }
  const primary = !groupOnly && (onOpenChat || openChat);
  const secondary: Array<{ key: string; label: string; icon: React.ReactNode; run: () => void }> =
    [];
  const selfSports =
    !groupOnly && qq && person.identityValue === session.binding?.expectedAccountUin;
  if (selfSports)
    secondary.push({
      key: 'sports',
      label: 'QQ 运动',
      icon: <Footprints size={14} aria-hidden />,
      run: () => setSportsOpen(true),
    });
  if (!groupOnly && (exists || person.clone) && onPreviewChat)
    secondary.push({
      key: 'chat-preview',
      label: '预览消息',
      icon: <Eye size={14} />,
      run: () => navigate(onPreviewChat, false),
    });
  if (group)
    secondary.push({
      key: 'group-speech',
      label: '本群发言',
      icon: <MessageSquareText size={14} aria-hidden />,
      run: () => navigate(() => previewSpeech?.open(person, previewSource), false),
    });
  if (!groupOnly && qq && openSpace)
    secondary.push({
      key: 'space',
      label: '查看空间',
      icon: <FEATURE_ICONS.qzone size={14} aria-hidden />,
      run: () => navigate(() => openSpace(person.identityValue, person.nick || person.displayName)),
    });
  if (!groupOnly && qq && session.available && person.identityValue.length <= 16)
    secondary.push({
      key: 'online-profile',
      label: '在线资料',
      icon: <Eye size={14} />,
      run: () => setGroupView('online-profile'),
    });
  if (group)
    secondary.push({
      key: 'group-analysis',
      label: '聊天分析',
      icon: <BarChart3 size={14} />,
      run: () =>
        onAnalyze
          ? onAnalyze({
              kind: 'member',
              groupCode: group.groupCode,
              memberUid: uid,
              memberUin: person.identityValue,
            })
          : setGroupView('analysis'),
    });
  return (
    <>
      <div className="weq-profile-actions weq-contact-actions weq-profile-card-actions">
        {primary ? (
          <button
            type="button"
            className={
              person.clone || exists
                ? 'weq-contact-secondary weq-set-btn-primary'
                : 'weq-contact-secondary'
            }
            onClick={() =>
              navigate(() => {
                if (onOpenChat) onOpenChat();
                else
                  openChat?.({
                    kind: 'direct',
                    user: person,
                    tempSourceGroupCode: person.profileContext?.groupCode,
                    tempSourceGroupName: person.profileContext?.groupName,
                  });
              })
            }
          >
            <FEATURE_ICONS.messages size={14} aria-hidden />
            {person.clone || exists || !resolved ? '打开会话' : '发起会话'}
          </button>
        ) : null}
        {secondary.map((item) => (
          <button key={item.key} type="button" className="weq-contact-secondary" onClick={item.run}>
            {item.icon}
            {item.label}
          </button>
        ))}
      </div>
      {groupView === 'online-profile' && session.available ? (
        <OnlinePersonCard uin={person.identityValue} onClose={() => setGroupView(null)} />
      ) : null}
      {sportsOpen && selfSports ? (
        <QQSportsDialog
          key={`${session.binding?.expectedAccountConfigId}:${person.identityValue}`}
          uin={person.identityValue}
          onClose={() => setSportsOpen(false)}
        />
      ) : null}
      {groupView === 'analysis' && group ? (
        <MemberAnalyticsDialog
          groupCode={group.groupCode}
          groupName={group.groupName}
          member={{
            uid,
            name: person.displayName,
            uin: person.identityValue,
            avatarUrl: person.avatarUrl,
          }}
          onClose={() => setGroupView(null)}
        />
      ) : null}
    </>
  );
}
