import { AnimatedDetails } from '../AnimatedDetails';
import { formatDateTime, timeDate } from '@weq/time';
import { Fragment, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Bot, Building2, ChevronDown, History } from 'lucide-react';
import {
  occupationText,
  bloodTypeText,
  chineseZodiacText,
  profileTimeText,
} from '@weqbot/protocol/profile-values';
import {
  CONTACT_IDENTITY_BODY_FIELDS,
  isContactIdentityBodyField,
  type ContactCardContent,
  type ContactCardSettings,
  type ContactGroupField,
} from '@weq/service/contact-card';
import { contactCardFieldGroup } from '../../lib/contactCardSections';
import { Avatar } from '../../im-template/template/primitives';
import type { Contact } from '../../im-template/template/types';
import { displayUserName } from '../../im-template/template/user';
import { CopyButton } from '../CopyButton';
import { contactBirth } from '../../lib/contactBirth';
import { albumMediaUrl, collectionImageUrl, dressUrl, qqShowUrl } from '../../lib/resourceUrl';
import { ShimmerImage } from '../ShimmerImage';
import {
  ContactWorkspaceNavigationContext,
  type ContactWorkspaceTab,
} from '../../lib/profileNavigation';
import { relationMeta } from '../../lib/profileRelations';
import { usePersonRelationship, useGroupRelationship } from '../../lib/contactRelationship';
import { useCardDisplayNames } from '../../hooks/useCardDisplayNames';
import {
  PROFILE_QUERY_OPTIONS,
  useContactDress,
  useContactQqShow,
  useContactStats,
  type ProfilePerson,
} from '../../hooks/useContactCard';
import { useQQWriteSession } from '../../hooks/useQQWriteSession';
import { client, trpc } from '../../trpc/client';
import { PersonRelationshipStatus } from '../RelationshipStatus';
import { OnlineStatus } from '../OnlineStatus';
import { ContactBirthdayRow } from '../ContactBirthdayRow';
import { NumericText } from '../NumericText';
import { CommonRelationships } from '../qq-actions/CommonRelationships';
import { FriendClue } from '../qq-actions/FriendClue';
import { ProfileLikeAction } from '../qq-actions/ProfileLikeAction';
import { QQProfileField } from '../QQProfileField';
import { QQLevel } from '../QQLevel';
import { VirtualConversationBadge } from '../VirtualConversationAvatar';
import { QQGroupMemberControls } from '../QQGroupMemberControls';
import { openMediaPreview } from '../mediaPreviewStore.shared';
import { QqShowGallery } from '../QqShowGallery';
import { ProfileExtraDialog, ProfileLabelAlbum, type ProfileExtraView } from '../ProfileExtras';
import { SportsProfileRow } from '../QQSportsDialog';
import {
  ContactEmptyState,
  ContactInlineError,
  ContactRow,
  ContactSection,
  ContactTechnicalDetails,
} from './ContactRow';
import '../../styles/contact-card.css';
import { ContactFieldHistoryButton } from './ContactFieldHistory';
import { useContactFieldHistoryAvailable } from './ContactFieldHistory.shared';
import { useGroupMemberUnmute } from '../../hooks/useGroupMemberUnmute';
import { CalendarNavigationContext } from '../../lib/calendarNavigation';
import { GroupSenderNameHistory } from './GroupSenderNameHistory';
import { useGroupMemberTimeNavigation } from '../../hooks/useGroupMemberTimeNavigation';
import { previewMemberView } from '../../hooks/useGroupProfile';
import { SelfProfileSlot } from '../SelfProfileFields';
import { useSelfProfileFields } from '../SelfProfileFields.shared';
import { ProfileDisplayEntry } from '../ProfileDisplaySettings';
import { SelfAvatarHistory } from '../SelfAvatarHistory';
import { SelfOnlineStatus } from '../SelfOnlineStatus';
import {
  ContactOnlineOccupation,
  ContactOnlineRegion,
  ContactOnlineSchool,
} from './ContactOnlineFields';
import { useTabActive } from '../RetainedTabs.shared';
export type { ContactCardGroup } from '../../lib/contactCardSections';

const automaticFields: readonly ContactCardContent[] = [
  'qqShow',
  'labels',
  'common',
  'marks',
  'level',
  'likes',
  'energy',
  'sports',
  'company',
  'description',
  'email',
  'friendClue',
  'botDescription',
  'botFeatures',
];

/** 标题、副标题、编号与关系：名片和资料页共用同一份身份区。 */
export function ContactIdentity({
  person,
  pendant = false,
  settings,
  cardBody = false,
  full = false,
}: {
  person: ProfilePerson;
  pendant?: boolean;
  settings?: ContactCardSettings;
  /** 名片与联系人资料页共用分行身份正文。 */
  cardBody?: boolean;
  full?: boolean;
}) {
  const relationship = usePersonRelationship(person);
  const self = useSelfProfileFields();
  const showAvatar = full || settings?.visible.avatar !== false;
  const showNickname = full || settings?.visible.nickname !== false;
  const showNumber = full || settings?.visible.qqNumber !== false;
  const showRemark = full || settings?.visible.remark !== false;
  const names = useCardDisplayNames(
    'user',
    person.identityValue,
    (showAvatar || showNickname || showRemark) &&
      !person.clone &&
      ['QQ', 'UIN'].includes(person.identityLabel),
  );
  const remark = person.clone ? undefined : (names?.remark ?? person.remark)?.trim();
  // 主标题必须是真实昵称（云端昵称 → 本地昵称 → 身份），备注单独展示，不顶替标题。
  const nickname = !person.clone ? names?.name || person.nick?.trim() : undefined;
  const title = person.clone
    ? person.displayName
    : nickname || (showNumber ? person.identityValue || person.username : '联系人');
  const renderName = (value: ReactNode, copyable: boolean) => {
    const className = 'weq-profile-name weq-contact-name';
    return copyable && typeof value === 'string' && value.trim() ? (
      <CopyButton
        text={value}
        className={className}
        title="复制昵称"
        aria-label={`复制昵称：${value}`}
      >
        {value}
      </CopyButton>
    ) : (
      <span className={className}>{value}</span>
    );
  };
  const identity = person.clone ? person.id.replace(/^virtual:/, '') : person.identityValue;
  const identityLabel = person.clone ? 'ID' : person.identityLabel;
  const showRelationship = full || settings?.visible.friendRelationship !== false;
  const showCategory = full || settings?.visible.category !== false;
  const showAccountIdentity =
    !person.clone && (full || settings?.visible.accountIdentity !== false);
  const editableRemark =
    relationship === 'friend' && !person.clone && /^u_/.test(person.uid || person.id);
  const showStatus = !person.clone && settings?.visible.status !== false;
  const onlineStatus = person.onlineStatus?.trim();
  const customStatus = person.customStatus?.trim();
  const fallbackStatus =
    (onlineStatus && customStatus && !onlineStatus.includes(customStatus)
      ? `${onlineStatus} · ${customStatus}`
      : onlineStatus || customStatus) || (relationship === 'self' ? '尚未读取' : undefined);
  const remarks =
    showRemark && (remark || editableRemark) ? (
      <div className="weq-contact-remarks">
        {editableRemark ? (
          <QQProfileField
            field="friendRemark"
            target={person.uid || person.id}
            nameTarget={person.identityValue}
            initial={remark || ''}
            valueClassName="weq-profile-identity-remark"
          />
        ) : (
          <ContactRow label="备注" value={remark} valueClassName="weq-profile-identity-remark" />
        )}
      </div>
    ) : null;
  const signatureTime = settings?.visible.signatureUpdated
    ? profileTimeText(person.sigUpdateTime)
    : null;
  const showQid = !person.clone && settings?.visible.qid !== false;
  const showUid = !person.clone && settings?.visible.uid && /^u_/.test(person.uid || person.id);
  const showSignature = !person.clone && (settings?.visible.signature !== false || signatureTime);
  const avatarClass = `weq-profile-avatar${person.clone ? ' weq-clone-profile-avatar' : ''}`;
  const avatarContent = (
    <>
      <Avatar name={title} avatarUrl={person.avatarUrl} seed={person.identityValue} />
      {person.clone ? <VirtualConversationBadge /> : null}
      {pendant && !person.clone && ['QQ', 'UIN'].includes(person.identityLabel) ? (
        <ContactPendant person={person} />
      ) : null}
    </>
  );
  const orderedIdentity =
    full || !settings
      ? CONTACT_IDENTITY_BODY_FIELDS
      : settings.order.filter(isContactIdentityBodyField);
  const identityRows = {
    remark: remarks,
    qqNumber: showNumber ? (
      <ContactRow
        label={identityLabel}
        value={identity}
        number
        copyValue={identity}
        activateTitle={`复制 ${identityLabel}${['ID', 'QID', 'UID'].includes(identityLabel) ? '' : ' 号码'}`}
      />
    ) : null,
    qid: showQid ? (
      <ContactRow
        label="QID"
        value={person.qid}
        number
        copyValue={person.qid ?? undefined}
        activateTitle="复制 QID"
      />
    ) : null,
    uid: showUid ? (
      <ContactRow
        label="UID"
        value={person.uid || person.id}
        number
        copyValue={person.uid || person.id}
        activateTitle="复制 UID"
      />
    ) : null,
    signature: showSignature ? (
      self ? (
        <SelfProfileSlot
          field="signature"
          valueHasAction
          renderValue={(value) => (
            <SignatureRow
              unframed
              text={typeof value === 'string' ? value : '尚未读取'}
              historyUin={person.identityValue}
              updated={signatureTime}
            />
          )}
        />
      ) : (
        <SignatureRow
          key={person.identityValue}
          text={settings?.visible.signature !== false ? person.signature || '' : ''}
          updated={signatureTime}
          historyUin={
            person.kind !== 'bot' &&
            !person.extInfo?.isEnterprise &&
            ['QQ', 'UIN'].includes(person.identityLabel) &&
            /^[1-9]\d{4,19}$/.test(person.identityValue)
              ? person.identityValue
              : undefined
          }
        />
      )
    ) : null,
  };
  return (
    <>
      <div className="weq-profile-hero weq-contact-identity" data-privacy-sensitive>
        {showAvatar ? (
          <>
            <div className={self ? 'weq-self-identity-avatar' : 'weq-profile-avatar-pass'}>
              {relationship === 'self' && !person.clone ? (
                <SelfAvatarHistory uin={person.identityValue} className={avatarClass}>
                  {avatarContent}
                </SelfAvatarHistory>
              ) : (
                <button
                  type="button"
                  className={avatarClass}
                  title="查看头像"
                  aria-label="查看头像"
                  onClick={() =>
                    person.avatarUrl &&
                    openMediaPreview({
                      items: [
                        {
                          key: person.avatarUrl,
                          kind: 'image',
                          src: person.avatarUrl,
                          title: title,
                        },
                      ],
                    })
                  }
                >
                  {avatarContent}
                </button>
              )}
            </div>
            <ContactFieldHistoryButton field="avatar" label="头像" />
          </>
        ) : null}
        <div className="weq-profile-heading">
          <div className="weq-contact-title-line">
            {showNickname ? (
              <div className="weq-contact-name-line">
                <SelfProfileSlot
                  field="nickname"
                  inline
                  renderValue={(value, editable) =>
                    value === '' ? renderName('未设置', false) : renderName(value, !editable)
                  }
                >
                  {renderName(title, Boolean(nickname))}
                </SelfProfileSlot>
                <ContactFieldHistoryButton field="nick" label="昵称" />
              </div>
            ) : null}
            {showStatus ? (
              <div className="weq-contact-status-line">
                {/^u_/.test(person.uid || person.id) ? (
                  <OnlineStatus
                    uid={person.uid || person.id}
                    showBaseStatus
                    fallbackText={fallbackStatus}
                    selfUin={relationship === 'self' ? person.identityValue : undefined}
                  />
                ) : relationship === 'self' ? (
                  <SelfOnlineStatus uin={person.identityValue}>
                    <span className="weq-contact-status" title={fallbackStatus}>
                      {fallbackStatus}
                    </span>
                  </SelfOnlineStatus>
                ) : fallbackStatus ? (
                  <span className="weq-contact-status" title={fallbackStatus}>
                    {fallbackStatus}
                  </span>
                ) : null}
                {!self ? <ContactFieldHistoryButton field="status" label="在线状态" /> : null}
              </div>
            ) : null}
          </div>
          <div className="weq-contact-meta">
            {!person.clone && (showRelationship || showCategory) ? (
              <PersonRelationshipStatus
                person={person}
                editableCategory
                showRelationship={showRelationship}
                showCategory={showCategory}
              />
            ) : null}
            {showRelationship ? (
              <ContactFieldHistoryButton field="relationship" label="好友关系" />
            ) : null}
            {showCategory ? <ContactFieldHistoryButton field="category" label="好友分组" /> : null}
            {showAccountIdentity && person.kind === 'bot' ? (
              <span className="weq-contact-identity-kind">
                <Bot size={12} />
                机器人
              </span>
            ) : null}
            {showAccountIdentity && person.extInfo?.isEnterprise ? (
              <span className="weq-contact-identity-kind">
                <Building2 size={12} />
                企业用户
              </span>
            ) : null}
          </div>
          {!cardBody ? (
            <div className="weq-contact-meta">
              {showNumber ? <IdentityNumber label={identityLabel} value={identity} /> : null}
              {showQid && person.qid ? <IdentityNumber label="QID" value={person.qid} /> : null}
              {showUid ? <IdentityNumber label="UID" value={person.uid || person.id} /> : null}
            </div>
          ) : null}
        </div>
      </div>
      {cardBody ? (
        <div className="weq-contact-identity-body weq-profile-data">
          {orderedIdentity.map((key) => (
            <Fragment key={key}>{identityRows[key]}</Fragment>
          ))}
        </div>
      ) : (
        remarks
      )}
    </>
  );
}

function IdentityNumber({ label, value }: { label: string; value: string }) {
  if (!['QQ', 'QID', 'UID'].includes(label))
    return (
      <span className="weq-contact-number">
        {label} <span className="weq-number">{value}</span>
      </span>
    );
  return (
    <span className="weq-contact-number">
      {label}{' '}
      <CopyButton
        text={value}
        className="weq-contact-value"
        title={`复制 ${label}`}
        aria-label={['ID', 'QID', 'UID'].includes(label) ? `复制 ${label}` : `复制 ${label} 号码`}
      >
        <span className="weq-number">{value}</span>
      </CopyButton>
    </span>
  );
}

function ContactPendant({ person }: { person: ProfilePerson }) {
  const result = useContactDress(person.identityValue, person.kind !== 'bot');
  const url = result.data?.widgetUrl;
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  return url && failedUrl !== url ? (
    <img
      className="weq-contact-pendant"
      src={dressUrl(url)}
      alt="头像挂件"
      draggable={false}
      onError={() => setFailedUrl(url)}
    />
  ) : null;
}

function QqShowRow({ person }: { person: ProfilePerson }) {
  const hasHistory = useContactFieldHistoryAvailable('QQ 秀');
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const query = useContactQqShow(person.identityValue);
  const url = query.data?.hasShow ? query.data.url : null;
  if (!url) return hasHistory ? <ContactRow label="QQ 秀" value={null} /> : null;
  return (
    <>
      <ContactRow label="QQ 秀">
        <button
          type="button"
          className="weq-contact-qqshow weq-media-frame"
          ref={anchor}
          title="查看 QQ 秀展柜"
          aria-label="查看 QQ 秀展柜"
          onClick={() => setOpen((value) => !value)}
        >
          <ShimmerImage src={qqShowUrl(url, query.data?.expiresAt)} alt="当前 QQ 秀" />
        </button>
      </ContactRow>
      {open ? (
        <QqShowGallery
          uin={person.identityValue}
          anchor={anchor.current}
          name={displayUserName(person)}
          currentRevision={Number(/\/(\d+)\.png/.exec(url)?.[1]) || null}
          onClose={() => {
            setOpen(false);
            anchor.current?.focus({ preventScroll: true });
          }}
        />
      ) : null}
    </>
  );
}

function ContactStats({
  person,
  field,
  preview = false,
}: {
  person: ProfilePerson;
  field: 'level' | 'likeCount';
  preview?: boolean;
}) {
  const uid = person.uid || person.id;
  const query = useContactStats(person.identityValue, uid, field);
  const value = query.data?.[field];
  const label = field === 'level' ? 'QQ 等级' : '累计获赞';
  if (typeof value !== 'number') return <ContactRow label={label} value={null} />;
  if (field === 'level')
    return (
      <ContactRow label={label}>
        <QQLevel level={value} showValue />
      </ContactRow>
    );
  const readout = <NumericText>{value.toLocaleString('zh-CN')}</NumericText>;
  return (
    <ContactRow label={label}>
      {!preview ? (
        <ProfileLikeAction uid={uid} uin={person.identityValue} name={displayUserName(person)}>
          {readout}
        </ProfileLikeAction>
      ) : (
        readout
      )}
    </ContactRow>
  );
}

function ExtraField({
  person,
  field,
}: {
  person: ProfilePerson;
  field: 'company' | 'description' | 'email' | 'hometown';
}) {
  const session = useQQWriteSession(`contact-details:${person.id}`, true);
  const active = useTabActive();
  const query = trpc.account.profileExtras.details.useQuery(
    {
      expectedAccountUin: session.binding?.expectedAccountUin ?? '',
      expectedAccountConfigId: session.binding?.expectedAccountConfigId ?? '',
      uin: person.identityValue,
    },
    { ...PROFILE_QUERY_OPTIONS, enabled: active && session.available },
  );
  const data = query.data?.targetUin === person.identityValue ? query.data : null;
  if (field === 'hometown')
    return <ContactRow label="家乡" value={data?.errors.hometown ?? data?.hometownText} />;
  if (field === 'company') return <ContactRow label="公司" value={data?.company} />;
  if (field === 'description')
    return <ContactRow label="个人说明" value={data?.personalDescription} />;
  const email = data?.email ?? undefined;
  return <ContactRow label="邮箱" value={email} copyValue={email} number />;
}

function EnergyRow({ person }: { person: ProfilePerson }) {
  const session = useQQWriteSession(`profile-extras:${person.identityValue}`, true);
  const query = trpc.account.profileExtras.energy.useQuery(
    {
      expectedAccountUin: session.binding?.expectedAccountUin ?? '',
      expectedAccountConfigId: session.binding?.expectedAccountConfigId ?? '',
      uin: person.identityValue,
    },
    { ...PROFILE_QUERY_OPTIONS, enabled: session.available },
  );
  const score = query.data?.targetUin === person.identityValue ? query.data.score : null;
  return (
    <ContactRow
      label="QQ 能量值"
      value={typeof score === 'number' ? <NumericText>{score}</NumericText> : null}
    />
  );
}

function LabelsRow({ person, preview }: { person: ProfilePerson; preview: boolean }) {
  const self = useSelfProfileFields();
  const session = useQQWriteSession(`profile-extras:${person.identityValue}`, true);
  const input = {
    expectedAccountUin: session.binding?.expectedAccountUin ?? '',
    expectedAccountConfigId: session.binding?.expectedAccountConfigId ?? '',
    uin: person.identityValue,
  };
  const query = trpc.account.profileExtras.personalityLabels.useQuery(input, {
    ...PROFILE_QUERY_OPTIONS,
    enabled: session.available,
  });
  const data = query.data?.targetUin === person.identityValue ? query.data : null;
  const fallback = [...new Set(person.extInfo?.interests ?? [])];
  if (self && !data?.labels.length)
    return (
      <ProfileDisplayEntry field="personalityLabels">
        {fallback.join(' · ') || '未设置'}
      </ProfileDisplayEntry>
    );
  if (!(data ? data.labels.length : fallback.length))
    return <ContactRow label="标签" value={self ? '未设置' : null} />;
  return (
    <>
      <ContactRow label="标签">
        <div className="weq-profile-tags">
          {data
            ? data.labels.map((label) => (
                <ProfileLabelAlbum
                  key={`${input.expectedAccountUin}:${input.expectedAccountConfigId}:${input.uin}:${label.id}`}
                  input={input}
                  online={session.available}
                  label={label}
                  refresh={query.refetch}
                  disabled={preview}
                />
              ))
            : fallback.map((text) => (
                <span key={text} className="weq-profile-interest">
                  {text}
                </span>
              ))}
        </div>
      </ContactRow>
      {query.error ? (
        <ContactInlineError
          message="标签加载失败，当前显示本地标签。"
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : null}
    </>
  );
}

function MarksRow({ person, onOpen }: { person: ProfilePerson; onOpen: () => void }) {
  const session = useQQWriteSession(`contact-marks:${person.id}`, true);
  const query = trpc.account.mutualMark.get.useQuery(
    {
      uin: person.identityValue,
      expectedAccountUin: session.binding?.expectedAccountUin ?? '',
      expectedAccountConfigId: session.binding?.expectedAccountConfigId ?? '',
    },
    { ...PROFILE_QUERY_OPTIONS, enabled: session.available },
  );
  const marks = query.data
    ? query.data.categories
        .flatMap((category) => category.marks)
        .filter((mark) => mark.isLightup || mark.isWearing)
        .map((mark) => ({ id: mark.id, text: mark.name, icon: mark.iconUrl }))
    : (person.extInfo?.interactMarks ?? []).map((mark) => ({
        id: mark.markId,
        text: mark.type || `互动标识 ${mark.markId ?? ''}`,
        icon: mark.iconUrl,
      }));
  if (!marks.length) return null;
  return (
    <ContactRow label="互动标识">
      <div className="weq-profile-tags">
        {marks.map((mark) => (
          <button
            type="button"
            className="weq-contact-value"
            key={`${mark.id}:${mark.text}`}
            onClick={onOpen}
          >
            {mark.icon ? (
              <span className="weq-media-icon-frame" style={{ width: 18, height: 18 }}>
                <ShimmerImage
                  width={18}
                  height={18}
                  src={collectionImageUrl(mark.icon)}
                  alt="互动标识"
                />
              </span>
            ) : null}
            {mark.text}
          </button>
        ))}
      </div>
    </ContactRow>
  );
}

function BotDescription({ person }: { person: ProfilePerson }) {
  const session = useQQWriteSession(`contact-bot:${person.id}`, true);
  const query = useQuery({
    queryKey: ['contact-bot', session.binding, person.uid || person.id],
    queryFn: () =>
      client.account.getBotProfile.query({ uid: person.uid || person.id, ...session.binding }),
    enabled: Boolean(session.binding),
    ...PROFILE_QUERY_OPTIONS,
  });
  const description = query.data?.description;
  return description ? <p className="weq-contact-description">{description}</p> : null;
}

function BotFeaturesRow({ person }: { person: ProfilePerson }) {
  const session = useQQWriteSession(`contact-bot:${person.id}`, true);
  const query = useQuery({
    queryKey: ['contact-bot', session.binding, person.uid || person.id],
    queryFn: () =>
      client.account.getBotProfile.query({ uid: person.uid || person.id, ...session.binding }),
    enabled: Boolean(session.binding),
    ...PROFILE_QUERY_OPTIONS,
  });
  const data = query.data;
  if (!data?.wakeCommand && !data?.welcome && !(data?.commands.length ?? 0)) return null;
  return (
    <>
      <ContactRow label="唤醒指令" value={data?.wakeCommand} mono />
      <ContactRow label="欢迎语" value={data?.welcome} />
      {data?.commands.length ? (
        <ContactRow label="机器人命令">
          <AnimatedDetails className="weq-contact-command-list">
            <summary>
              共 {<span className="weq-number weq-number-inherit">{data.commands.length}</span>} 条
            </summary>
            {data.commands.map((command) => (
              <p key={command.id}>
                <code>{command.command}</code> {command.description}
              </p>
            ))}
          </AnimatedDetails>
        </ContactRow>
      ) : null}
    </>
  );
}

function SignatureHistory({ uin, children }: { uin: string; children?: ReactNode }) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  return (
    <>
      <button
        type="button"
        className={children ? 'weq-contact-signature-text' : undefined}
        title="查看个性签名"
        aria-label="查看个性签名"
        aria-haspopup="dialog"
        aria-expanded={Boolean(anchor)}
        onClick={(event) => {
          const button = event.currentTarget;
          const selection = button.ownerDocument.getSelection();
          if (selection?.toString() && button.contains(selection.anchorNode)) return;
          setAnchor((previous) => (previous ? null : button));
        }}
      >
        {children ?? <History size={12} />}
      </button>
      {anchor ? (
        <ProfileExtraDialog
          uin={uin}
          view="signatures"
          anchor={anchor}
          onClose={() => setAnchor(null)}
        />
      ) : null}
    </>
  );
}

function SignatureRow({
  text,
  historyUin,
  updated,
  unframed = false,
}: {
  text: string;
  historyUin?: string;
  updated?: string | null;
  unframed?: boolean;
}) {
  const hasHistory = useContactFieldHistoryAvailable('个性签名');
  const [open, setOpen] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const content = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const element = content.current;
    if (!element) {
      setOverflow(false);
      return;
    }
    const measure = () => {
      const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
      setOverflow(element.scrollHeight > lineHeight * 3 + 1);
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [text]);
  if (!text && !updated) return hasHistory ? <ContactRow label="个性签名" value={null} /> : null;
  const body = (
    <>
      <div className={`weq-contact-signature${open ? ' is-open' : ''}`}>
        {!text ? null : historyUin ? (
          <SignatureHistory uin={historyUin}>
            <span className="weq-contact-signature-value" ref={content}>
              {text}
            </span>
          </SignatureHistory>
        ) : (
          <span className="weq-contact-signature-value" ref={content}>
            {text}
          </span>
        )}
        {updated ? <span className="weq-contact-signature-time">更新于 {updated}</span> : null}
        {overflow ? (
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? '收起' : '展开'}
            <ChevronDown size={12} className={open ? 'is-open' : undefined} />
          </button>
        ) : null}
      </div>
    </>
  );
  return unframed ? body : <ContactRow label="个性签名">{body}</ContactRow>;
}

function memberTimeReadout(value?: string | null) {
  const date = timeDate(value);
  return date && date.getUTCFullYear() > 2000 ? (
    <NumericText>{formatDateTime(value)}</NumericText>
  ) : null;
}

/** 群内资料：名片里是独立分区，资料页里沿用章节自己的标题。 */
export function ContactGroupContent({
  person,
  settings,
  full = false,
  onNavigate,
}: {
  person: ProfilePerson;
  settings: ContactCardSettings;
  full?: boolean;
  onNavigate?: () => void;
}) {
  const context = person.profileContext;
  const relationship = useGroupRelationship({ id: context?.groupCode });
  const cachedMember = { ...person, ...context?.member };
  const visibleOrder = settings.groupOrder.filter((key) => full || settings.visible[key]);
  const action = useGroupMemberUnmute({
    groupCode: context?.groupCode ?? '',
    uid: person.uid || person.id,
    name: displayUserName(person),
    role: cachedMember.role,
    muteUntil: cachedMember.muteUntil,
    readDetails: visibleOrder.some((key) => key !== 'senderNameHistory' && key !== 'leftGroup'),
  });
  const freshMember = action.member ? previewMemberView(action.member) : null;
  const member = freshMember
    ? {
        ...cachedMember,
        ...freshMember,
        role: cachedMember.role === 'owner' ? ('owner' as const) : freshMember.role,
        joinedAt: freshMember.joinedAt || cachedMember.joinedAt,
        lastSpeakAt: freshMember.lastSpeakAt || cachedMember.lastSpeakAt,
        levelName: cachedMember.levelName,
      }
    : cachedMember;
  const navigate = useContext(CalendarNavigationContext);
  const locate = useGroupMemberTimeNavigation(
    {
      ...person,
      profileContext: context
        ? {
            ...context,
            member: {
              ...context.member,
              joinedAt: member.joinedAt,
              lastSpeakAt: member.lastSpeakAt,
            },
          }
        : undefined,
    },
    navigate,
    onNavigate,
  );
  if (!context || !visibleOrder.length) return null;
  const groupLevel = member.memberLevel ? (
    <>
      <span className="weq-number weq-number-inherit">{`Lv.${member.memberLevel}`}</span>
      {member.levelName ? ` · ${member.levelName}` : null}
    </>
  ) : (
    member.levelName
  );
  function memberTimeRow(key: 'joinedAt' | 'lastSpeakAt', label: string, value?: string | null) {
    const time = memberTimeReadout(value);
    return (
      <ContactRow
        label={label}
        value={time}
        onActivate={time && navigate ? () => void locate(key) : undefined}
        activateTitle={`定位到${label}`}
      />
    );
  }
  const editable = relationship !== 'nonmember' && !member.leftGroup;
  const profile = { card: member.card, title: member.customTitle ?? undefined, role: member.role };
  const editorProps = { groupCode: context.groupCode, uid: person.uid || person.id, profile };
  const rows: Record<ContactGroupField, ReactNode> = {
    groupNickname: editable ? (
      <QQGroupMemberControls {...editorProps} field="card" />
    ) : (
      <ContactRow label="群昵称" value={member.card} />
    ),
    groupTitle: editable ? (
      <QQGroupMemberControls {...editorProps} field="title" />
    ) : (
      <ContactRow label="专属头衔" value={member.customTitle} />
    ),
    groupRole: (
      <ContactRow
        label="群角色"
        value={member.role ? { owner: '群主', admin: '管理员', member: '成员' }[member.role] : null}
      />
    ),
    leftGroup: member.leftGroup ? <ContactEmptyState>已退出这个群</ContactEmptyState> : null,
    groupLevel: <ContactRow label="群等级" value={groupLevel} />,
    joinedAt: memberTimeRow('joinedAt', '入群时间', member.joinedAt),
    lastSpeakAt: memberTimeRow('lastSpeakAt', '最后群发言', member.lastSpeakAt),
    muteUntil: <MemberMuteUntil action={action} />,
    senderNameHistory: <GroupSenderNameHistory person={person} groupCode={context.groupCode} />,
  };
  if (full)
    return (
      <>
        {visibleOrder.map((key) => (
          <Fragment key={key}>{rows[key]}</Fragment>
        ))}
      </>
    );
  return (
    <ContactSection
      fields
      title={context.groupName ? `群内资料 · ${context.groupName}` : '群内资料'}
    >
      {visibleOrder.map((key) => (
        <div className="weq-profile-row-slot" key={key}>
          {rows[key]}
        </div>
      ))}
    </ContactSection>
  );
}

function MemberMuteUntil({ action }: { action: ReturnType<typeof useGroupMemberUnmute> }) {
  if (!action.muted) return null;
  return (
    <ContactRow
      label="禁言截止"
      value={memberTimeReadout(new Date(action.until).toISOString())}
      onActivate={
        action.available ? (anchor) => void action.unmute(anchor.ownerDocument) : undefined
      }
      activateTitle="解除禁言"
    />
  );
}

export function ContactContent({
  person,
  settings,
  full = false,
  fields,
  onSection,
  onNavigate,
  localOnly = false,
  leading,
  preview = false,
  technicalDetails = full,
}: {
  person: ProfilePerson;
  settings: ContactCardSettings;
  full?: boolean;
  fields?: ContactCardContent[];
  onSection?: (section: ContactWorkspaceTab) => void;
  onNavigate?: () => void;
  localOnly?: boolean;
  /** 名片宿主的补充分区（群内资料）：显示在「个人资料」之前。 */
  leading?: ReactNode;
  /** 设置页预览：只渲染内容，不提供跳转。 */
  preview?: boolean;
  technicalDetails?: boolean;
}) {
  const [detail, setDetail] = useState<{ view: ProfileExtraView; anchor?: HTMLElement } | null>(
    null,
  );
  const navigate = useContext(ContactWorkspaceNavigationContext);
  const relationship = usePersonRelationship(person);
  const enabled = (key: ContactCardContent) =>
    (!fields || fields.includes(key)) && (full || settings.visible[key]);
  const ext = person.extInfo;
  const birth = contactBirth(person);
  const hasQQ =
    ['QQ', 'UIN'].includes(person.identityLabel) && /^[1-9]\d{4,19}$/.test(person.identityValue);
  const personal = !person.clone && person.kind !== 'bot' && !ext?.isEnterprise && hasQQ;
  const onlineFallback = personal && !localOnly && !preview;
  const occupation = occupationText(ext?.occupation);
  const region = [
    ...new Set(
      [ext?.country, ext?.province, ext?.city].map((part) => part?.trim()).filter(Boolean),
    ),
  ].join(' · ');
  const school = [ext?.school?.trim(), ext?.degree?.trim()].filter(Boolean).join(' · ');
  const relationIds = [
    ...new Set([person.extRelation?.displayId, ...(person.extRelation?.preselectedIds ?? [])]),
  ].filter((id): id is number => id !== undefined);
  const privileges = (ext?.privileges ?? []).filter((item) => item.opened && item.iconUrl);
  const technical = technicalDetails;
  function open(view: ProfileExtraView, anchor?: HTMLElement) {
    if (preview) return;
    if (view === 'education') setDetail({ view, anchor });
    else if (onSection) onSection(view);
    else setDetail({ view, anchor });
  }
  const rows: Partial<Record<ContactCardContent, ReactNode>> = {
    qqShow: hasQQ && !person.clone && person.kind !== 'bot' ? <QqShowRow person={person} /> : null,
    signature: person.signature ? (
      <SignatureRow
        key={person.identityValue}
        text={person.signature}
        historyUin={personal && !preview ? person.identityValue : undefined}
      />
    ) : null,
    signatureUpdated: (
      <ContactRow
        label="签名更新"
        value={profileTimeText(person.sigUpdateTime)}
        valueClassName="weq-contact-signature-time"
      />
    ),
    gender: (
      <SelfProfileSlot field="gender">
        {
          <ContactRow
            label="性别"
            value={person.gender === 1 ? '男' : person.gender === 2 ? '女' : null}
          />
        }
      </SelfProfileSlot>
    ),
    age: (
      <SelfProfileSlot field="age">
        <ContactRow
          label="年龄"
          value={birth.age === null ? null : <NumericText>{`${birth.age} 岁`}</NumericText>}
        />
      </SelfProfileSlot>
    ),
    birthday: (
      <SelfProfileSlot field="birthday">
        <ContactBirthdayRow birth={birth} />
      </SelfProfileSlot>
    ),
    constellation: (
      <SelfProfileSlot field="constellation">
        <ContactRow label="星座" value={birth.constellation?.name} />
      </SelfProfileSlot>
    ),
    zodiac: <ContactRow label="生肖" value={chineseZodiacText(ext?.zodiac)} />,
    bloodType: <ContactRow label="血型" value={bloodTypeText(ext?.bloodType)} />,
    occupation: (
      <SelfProfileSlot field="profession">
        {occupation || !onlineFallback ? (
          <ContactRow label="职业" value={occupation} />
        ) : (
          <ContactOnlineOccupation uin={person.identityValue} />
        )}
      </SelfProfileSlot>
    ),
    region: (
      <>
        <SelfProfileSlot field="region">
          {region || !onlineFallback ? (
            <ContactRow label="所在地" value={region} />
          ) : (
            <ContactOnlineRegion uin={person.identityValue} />
          )}
        </SelfProfileSlot>
        <SelfProfileSlot field="hometown">
          {onlineFallback ? <ExtraField person={person} field="hometown" /> : null}
        </SelfProfileSlot>
      </>
    ),
    school: (
      <SelfProfileSlot
        field="education"
        valueHasAction
        renderValue={(value) => (
          <button
            type="button"
            className="weq-profile-data-action"
            title="查看教育经历"
            onClick={(event) => open('education', event.currentTarget)}
          >
            {value}
          </button>
        )}
      >
        {ext?.school?.trim() || !onlineFallback ? (
          <ContactRow
            label="学校"
            value={school}
            onActivate={(anchor) => open('education', anchor)}
            activateTitle="查看教育经历"
          />
        ) : (
          <ContactOnlineSchool
            uin={person.identityValue}
            cachedDegree={ext?.degree}
            onOpen={(anchor) => open('education', anchor)}
          />
        )}
      </SelfProfileSlot>
    ),
    labels: personal ? (
      <ProfileDisplayEntry field="personalityLabels" unframed>
        <LabelsRow person={person} preview={preview} />
      </ProfileDisplayEntry>
    ) : null,
    photos: ext?.album.length ? (
      <ContactRow label="精选照片">
        <div className="weq-profile-album">
          {ext.album.map((photo, index) => {
            const url = photo.urls.find((item) => item.url)?.url;
            return url ? (
              <button
                type="button"
                key={photo.photoId ?? index}
                className="weq-profile-photo weq-media-frame"
                title="查看精选图片"
                aria-label="查看精选图片"
                onClick={() =>
                  openMediaPreview({
                    items: [
                      {
                        key: albumMediaUrl(url),
                        kind: 'image',
                        src: albumMediaUrl(url),
                        title: '精选图片',
                      },
                    ],
                  })
                }
              >
                <ShimmerImage src={albumMediaUrl(url)} alt="精选图片" loading="lazy" />
              </button>
            ) : null;
          })}
        </div>
      </ContactRow>
    ) : (
      <ContactRow label="精选照片" value={null} />
    ),
    status: null,
    common:
      personal && relationship !== 'self' ? (
        <CommonRelationships uin={person.identityValue} onNavigate={onNavigate} />
      ) : null,
    category: null,
    intimacy: (
      <ContactRow
        label="QQ 亲密度"
        value={person.intimacy ? <NumericText>{person.intimacy}</NumericText> : null}
      />
    ),
    relations: relationIds.length ? (
      <ContactRow label="关系标签">
        <div className="weq-profile-tags">
          {relationIds.map((id) => (
            <span className="weq-profile-tag" key={id}>
              {relationMeta(id).label}
            </span>
          ))}
        </div>
      </ContactRow>
    ) : (
      <ContactRow label="关系标签" value={null} />
    ),
    marks:
      personal && relationship === 'friend' ? (
        <MarksRow
          person={person}
          onOpen={() =>
            onSection
              ? onSection('marks')
              : navigate?.({
                  kind: 'person',
                  contact: { createdAt: '', ...person } as Contact,
                  tab: 'marks',
                })
          }
        />
      ) : null,
    privileges: privileges.length ? (
      <ContactRow label="已开通特权">
        <div className="weq-profile-privileges">
          {privileges.map((item) => (
            <span
              key={`${item.bizId}:${item.iconUrl}:${item.level}`}
              className="weq-media-icon-frame"
            >
              <ShimmerImage
                className="weq-profile-privilege"
                src={collectionImageUrl(item.iconUrl!)}
                alt={`特权 ${item.bizId ?? ''}`}
                title={`特权 ${item.bizId ?? ''}${item.level ? ` · ${item.level} 级` : ''}`}
                loading="lazy"
              />
            </span>
          ))}
        </div>
      </ContactRow>
    ) : (
      <ContactRow label="已开通特权" value={null} />
    ),
    level:
      hasQQ && !person.clone && person.kind !== 'bot' ? (
        <ContactStats person={person} field="level" />
      ) : null,
    likes: personal ? <ContactStats person={person} field="likeCount" preview={preview} /> : null,
    energy: personal ? <EnergyRow person={person} /> : null,
    uid: (
      <ContactRow
        label="UID"
        value={/^u_/.test(person.uid || person.id) ? person.uid || person.id : null}
        mono
        copyValue={person.uid || person.id}
        activateTitle="复制 UID"
      />
    ),
    friendClue:
      personal && relationship === 'friend' ? <FriendClue uid={person.uid || person.id} /> : null,
    company: personal ? (
      <SelfProfileSlot field="company">
        <ExtraField person={person} field="company" />
      </SelfProfileSlot>
    ) : null,
    description: personal ? (
      <SelfProfileSlot field="personalNote">
        <ExtraField person={person} field="description" />
      </SelfProfileSlot>
    ) : null,
    email: personal ? (
      <SelfProfileSlot field="email">
        <ExtraField person={person} field="email" />
      </SelfProfileSlot>
    ) : null,
    sports:
      personal && !localOnly && !preview ? <SportsProfileRow uin={person.identityValue} /> : null,
    botDescription: person.kind === 'bot' ? <BotDescription person={person} /> : null,
    botFeatures: person.kind === 'bot' ? <BotFeaturesRow person={person} /> : null,
  };
  const fieldGroup = contactCardFieldGroup;
  const ordered = (full && fields ? fields : settings.order).filter(
    (key) =>
      // 编号与当前状态由身份区承载（QID / UID 是身份区的可选项），正文不再重复一次。
      key !== 'qid' &&
      key !== 'uid' &&
      key !== 'status' &&
      (full || fieldGroup(key) !== 'identity') &&
      enabled(key) &&
      (!localOnly || !automaticFields.includes(key)),
  );
  // 编号与当前状态已由身份区承载，正文不重复（否则资料页会把 UID 显示两遍）。
  const buckets = {
    basic: ordered.filter(
      (key) => fieldGroup(key) === 'basic' || (full && fieldGroup(key) === 'identity'),
    ),
    social: ordered.filter((key) => fieldGroup(key) === 'social'),
    display: ordered.filter((key) => fieldGroup(key) === 'display'),
    account: ordered.filter((key) => fieldGroup(key) === 'account'),
    bot: ordered.filter((key) => fieldGroup(key) === 'bot'),
    tech: full ? ordered.filter((key) => fieldGroup(key) === 'tech') : [],
  };
  const blocks: Array<{ key: keyof typeof buckets; title: string; rows: ReactNode[] }> = [
    { key: 'basic', title: '个人资料', rows: [] },
    { key: 'social', title: '与我的关系', rows: [] },
    { key: 'display', title: '个性展示', rows: [] },
    { key: 'account', title: 'QQ 账号', rows: [] },
    { key: 'bot', title: '机器人信息', rows: [] },
    { key: 'tech', title: '技术详情', rows: [] },
  ];
  for (const block of blocks)
    block.rows = buckets[block.key]
      .map((key) => {
        const node = rows[key];
        return node ? (
          <div className="weq-profile-row-slot" key={key} data-profile-field={key}>
            {node}
          </div>
        ) : null;
      })
      .filter(Boolean) as ReactNode[];
  const techBlockRaw = blocks.find((block) => block.key === 'tech');
  if (!technical && techBlockRaw) techBlockRaw.rows = [];
  // 资料页技术详情：UID 始终在，不受名片开关影响。
  const techRows = technical
    ? ([['uid', rows.uid]] as const)
        .filter(([, node]) => Boolean(node))
        .map(([key, node]) => <Fragment key={key}>{node}</Fragment>)
    : [];
  const visibleBlocks = blocks.filter((block) => block.rows.length > 0);
  const techBlock = visibleBlocks.find((block) => block.key === 'tech');
  const titled = visibleBlocks.filter((block) => block.key !== 'tech');
  const sectioned = titled.length > 1;
  return (
    <>
      {!visibleBlocks.length ? (
        <ContactEmptyState>
          {person.clone ? '这个本地会话还没有可显示的资料。' : '没有可显示的公开资料。'}
        </ContactEmptyState>
      ) : null}
      {titled.length || leading ? (
        <div className="weq-profile-data weq-contact-sections">
          {leading}
          {titled.map((block) =>
            sectioned ? (
              <ContactSection key={block.key} title={block.title} fields>
                {block.rows}
              </ContactSection>
            ) : (
              <ContactSection key={block.key} title={block.title} hideTitle fields>
                {block.rows}
              </ContactSection>
            ),
          )}
          {techRows.length ? (
            <ContactTechnicalDetails>{techRows}</ContactTechnicalDetails>
          ) : techBlock ? (
            <ContactTechnicalDetails>{techBlock.rows}</ContactTechnicalDetails>
          ) : null}
        </div>
      ) : null}
      {detail && personal ? (
        <ProfileExtraDialog
          uin={person.identityValue}
          {...detail}
          onClose={() => setDetail(null)}
        />
      ) : null}
    </>
  );
}
