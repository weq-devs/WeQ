import { EmptyState } from '../EmptyState';
import { CompositionButton } from './CompositionButton';
/**
 * 合并转发的「发消息的人」选择器。
 *
 * 两种模式：
 *   - `conversation` —— 从聊天多选进入时，候选人**限制在该会话成员 + 自己**
 *     （模板层已经把成员带进来了，纯客户端过滤即可）。
 *   - `global` —— 从「合成聊天记录」空白卡片进入时，候选是**好友 + 跨群群友**
 *     （走统一搜索 `account.searchQuick`：先好友、后群友，不按群分类）。
 *
 * 两种模式都支持**直接填 QQ 号（头像自动按 uin 拉）+ 昵称**。
 */

import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { ChevronLeft, Search, UserPlus, SearchX } from 'lucide-react';
import { trpc } from '../../trpc/client';
import { QqAvatar } from '../QqAvatar';
import { WindowedList } from '../WindowedList';
import { type MfPerson, dedupePersons, personKey, searchPeople } from './SenderPicker.shared';

export function SenderPicker({
  mode,
  members,
  self,
  onPick,
  onBack,
}: {
  mode: 'conversation' | 'global';
  /** `conversation` 模式的候选人（会话成员）。 */
  members?: MfPerson[];
  /** 自己（两种模式都置顶，别把自己漏了）。 */
  self: MfPerson;
  onPick: (person: MfPerson) => void;
  onBack: () => void;
}): ReactElement {
  const [keyword, setKeyword] = useState('');
  const [manualOpen, setManualOpen] = useState(false);
  const [manualUin, setManualUin] = useState('');
  const [manualName, setManualName] = useState('');

  const needle = keyword.trim();

  const localPeople = useMemo(
    () => (mode === 'conversation' ? dedupePersons([self, ...(members ?? [])]) : []),
    [mode, members, self],
  );
  const localFiltered = useMemo(() => searchPeople(localPeople, needle), [localPeople, needle]);

  // 全局模式：防抖后走统一搜索（联系人含好友/非好友私聊/历史会话在前，群友在后）。
  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    if (mode !== 'global') return;
    const timer = window.setTimeout(() => setDebounced(needle), 220);
    return () => window.clearTimeout(timer);
  }, [mode, needle]);

  const quick = trpc.account.searchQuick.useQuery(
    {
      keyword: debounced,
      limit: 20,
      categories: ['contact', 'groupMember'],
      includeNamePinyin: true,
    },
    { enabled: mode === 'global' && debounced.length > 0, staleTime: 30_000 },
  );

  const contacts: MfPerson[] = useMemo(() => {
    if (mode !== 'global') return [];
    const directTypes = new Set([1, 10, 99, 100, 101]);
    return dedupePersons(
      (quick.data?.contacts ?? [])
        .filter((c) => !c.target && (!c.chatType || directTypes.has(c.chatType)))
        .map((c) => ({
          uid: c.uid,
          uin: c.uin,
          name: c.remark || c.nick || c.uin || c.uid,
        })),
    );
  }, [mode, quick.data]);

  const groupMembers: MfPerson[] = useMemo(() => {
    if (mode !== 'global') return [];
    const seen = new Set(contacts.flatMap((c) => [c.uid, c.uin].filter(Boolean)));
    return dedupePersons(
      (quick.data?.groupMembers ?? [])
        .filter((m) => !seen.has(m.memberUid) && !seen.has(m.memberUin))
        .map((m) => ({
          uid: m.memberUid,
          uin: m.memberUin,
          name: m.memberDisplay || m.memberUin,
        })),
    );
  }, [mode, quick.data, contacts]);

  return (
    <div className="weq-mf-picker">
      <div className="weq-mf-picker-head">
        <CompositionButton type="button" className="weq-mf-icon-btn" onClick={onBack} title="返回">
          <ChevronLeft size={18} />
        </CompositionButton>
        <strong>{mode === 'global' ? '选择发送人' : '选择会话成员'}</strong>
        <span className="weq-mf-picker-spacer" />
      </div>

      <div className="weq-mf-search">
        <Search size={14} />
        <input
          className="weq-mf-search-input"
          placeholder={mode === 'global' ? '搜索联系人 / 群友（昵称或 QQ 号）' : '搜索会话成员'}
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
          autoFocus
        />
      </div>

      {mode === 'conversation' && localFiltered.length ? (
        <WindowedList
          items={localFiltered}
          rowHeight={46}
          height={520}
          itemKey={personKey}
          className="weq-mf-picker-scroll"
          resetKey={needle}
          renderItem={(person) => <PersonRow person={person} onPick={onPick} />}
        />
      ) : (
        <div className="weq-mf-picker-scroll">
          {mode === 'conversation' ? (
            <EmptyState variant="inline" icon={<SearchX />} title="没有匹配的成员" />
          ) : (
            <>
              <div className="weq-mf-section">自己</div>
              <PersonRow person={self} onPick={onPick} />
              {!needle ? (
                <div className="weq-mf-empty">输入昵称或 QQ 号开始搜索（联系人优先，其次群友）</div>
              ) : quick.isLoading ? (
                <div className="weq-mf-empty">搜索中…</div>
              ) : contacts.length === 0 && groupMembers.length === 0 ? (
                <EmptyState
                  compact
                  icon={<SearchX />}
                  title="没有匹配的联系人或群友"
                  body="可在下方直接填写"
                />
              ) : (
                <>
                  {contacts.length > 0 ? (
                    <>
                      <div className="weq-mf-section">联系人</div>
                      {contacts.map((p) => (
                        <PersonRow key={`f:${p.uid || p.uin}`} person={p} onPick={onPick} />
                      ))}
                    </>
                  ) : null}
                  {groupMembers.length > 0 ? (
                    <>
                      <div className="weq-mf-section">群友</div>
                      {groupMembers.map((p) => (
                        <PersonRow key={`g:${p.uid || p.uin}`} person={p} onPick={onPick} />
                      ))}
                    </>
                  ) : null}
                </>
              )}
            </>
          )}
        </div>
      )}

      <div className="weq-mf-manual">
        {manualOpen ? (
          <div className="weq-mf-manual-form">
            <div className="weq-mf-manual-row">
              <QqAvatar uin={manualUin.trim()} size={34} />
              <input
                className="weq-mf-input"
                placeholder="QQ 号"
                inputMode="numeric"
                value={manualUin}
                onChange={(e) => setManualUin(e.target.value.replace(/\D/g, ''))}
              />
              <input
                className="weq-mf-input"
                placeholder="昵称"
                value={manualName}
                onChange={(e) => setManualName(e.target.value)}
              />
            </div>
            <CompositionButton
              type="button"
              className="weq-mf-primary"
              disabled={manualUin.trim().length < 5}
              disabledReason="请输入至少五位 QQ 号"
              onClick={() =>
                onPick({
                  uid: '',
                  uin: manualUin.trim(),
                  name: manualName.trim() || manualUin.trim(),
                })
              }
            >
              使用这个身份
            </CompositionButton>
          </div>
        ) : (
          <CompositionButton
            type="button"
            className="weq-mf-manual-toggle"
            onClick={() => setManualOpen(true)}
          >
            <UserPlus size={15} />
            直接填写 QQ 号和昵称
          </CompositionButton>
        )}
      </div>
    </div>
  );
}

function PersonRow({
  person,
  onPick,
}: {
  person: MfPerson;
  onPick: (person: MfPerson) => void;
}): ReactElement {
  return (
    <CompositionButton type="button" className="weq-mf-person" onClick={() => onPick(person)}>
      <QqAvatar uin={person.uin} size={30} className="weq-mf-person-avatar" />
      <span className="weq-mf-person-name">{person.name}</span>
      {person.uin && person.uin !== '0' ? (
        <span className="weq-mf-person-uin">
          <span className="weq-number weq-number-inherit">{person.uin}</span>
        </span>
      ) : null}
    </CompositionButton>
  );
}
export type { MfPerson } from './SenderPicker.shared';
