import { useEffect, useMemo, useRef, useState } from 'react';
import { ElementType, FaceSubType } from '@weq/codec';
import type { Conversation, User } from '../im-template/template/types';
import { toWireElements } from './compose/composeModel';
import { MessageSegmentsEditor } from './mergeForward/MergeForwardComposer';
import {
  codecElementToSeg,
  mfId,
  segHasContent,
  type MfReplySeg,
  type MfSeg,
  type MfSegKind,
} from './mergeForward/model';
import type { MfPerson } from './mergeForward/SenderPicker';

type EditableElement = Readonly<Record<string, unknown>> & { kind: string };
type OriginalSegment = { segment: MfSeg; element: EditableElement };
const editableKinds: MfSegKind[] = ['text', 'reply', 'face', 'ark', 'markdown'];
const groupEditableKinds: MfSegKind[] = ['text', 'at', ...editableKinds.slice(1)];

function person(user: User): MfPerson {
  return {
    uid: user.uid ?? (user.id.startsWith('self:') ? '' : user.id),
    uin: user.identityValue,
    name: user.displayName,
  };
}

function fromElement(element: EditableElement, group: boolean): MfSeg {
  switch (element.kind) {
    case 'text':
    case 'reply':
    case 'face':
    case 'ark':
    case 'markdown':
    case 'at': {
      if (element.kind === 'at' && !group) break;
      if (element.kind === 'markdown' && element.flashTransferInfo) break;
      if (
        element.kind === 'face' &&
        typeof element.subType === 'number' &&
        element.subType > FaceSubType.QQ_BUILTIN_NEW
      )
        break;
      const seg = codecElementToSeg(element);
      if (seg?.t === 'at') return { ...seg, all: seg.uid === 'all' };
      if (seg?.t === 'reply') {
        return {
          ...seg,
          // 私聊跳转用会话序号，群聊跳转用群内序号。
          origMsgSeq: group ? seg.origMsgSeq : (seg.origMsgIndex ?? seg.origMsgSeq),
        };
      }
      if (seg && seg.t !== 'card') return seg;
      break;
    }
  }
  return {
    t: 'opaque',
    id: mfId('seg'),
    element: { type: element.kind, data: element },
  };
}

function editedReply(
  seg: MfReplySeg,
  group: boolean,
  original?: OriginalSegment,
): EditableElement | undefined {
  const previous = original?.segment.t === 'reply' ? original.segment : undefined;
  const seqChanged = seg.origMsgSeq !== (previous?.origMsgSeq ?? 0);
  const senderChanged = seg.origSenderUin !== previous?.origSenderUin;
  const nameChanged = seg.senderName !== previous?.senderName;
  const summaryChanged = seg.summary !== previous?.summary;
  if (!seqChanged && !senderChanged && !nameChanged && !summaryChanged) return original?.element;
  if (
    (!previous || seqChanged) &&
    (!Number.isInteger(seg.origMsgSeq) || seg.origMsgSeq < 1 || seg.origMsgSeq > 0xffff_ffff)
  ) {
    throw new Error('请输入有效的被引用消息序号。');
  }
  if (
    senderChanged &&
    seg.origSenderUin !== undefined &&
    (!Number.isInteger(seg.origSenderUin) ||
      seg.origSenderUin < 1 ||
      seg.origSenderUin > 0xffff_ffff)
  ) {
    throw new Error('请输入有效的被引用者 QQ 号。');
  }
  const next: Record<string, unknown> & { kind: 'reply' } = {
    ...original?.element,
    kind: 'reply',
  };
  if (seqChanged) {
    next.origMsgSeq = group ? seg.origMsgSeq : undefined;
    next.origMsgIndex = group ? undefined : seg.origMsgSeq;
    next.replyOrigMsgSeqCopy = undefined;
  }
  if (senderChanged) {
    next.origSenderUin = seg.origSenderUin;
    next.origSenderUid = undefined;
  }
  if (seqChanged || senderChanged) {
    next.origMsgId = undefined;
    next.replyOrigMsgIdRef = undefined;
    next.origMsgTime = undefined;
  }
  if (nameChanged) next.replyOrigSenderNick = seg.senderName;
  if (seqChanged || senderChanged || nameChanged) next.replyOrigSenderBlob = undefined;
  if (!previous || summaryChanged) {
    const textContent = seg.summary ?? '';
    next.origElements = [{ elementType: ElementType.TEXT, textContent }];
    next.replyTextSummary = textContent;
  }
  return next;
}

function editedElement(
  seg: Exclude<MfSeg, MfReplySeg>,
  original?: EditableElement,
): EditableElement | undefined {
  if (seg.t === 'text' ? !seg.text : !segHasContent(seg)) return undefined;
  switch (seg.t) {
    case 'text':
      return { ...original, kind: 'text', textContent: seg.text, urlVerifyFlag: undefined };
    case 'at': {
      if (!seg.uid) throw new Error('请选择群成员或填写被提及者的 UID。');
      const [encoded] = toWireElements([seg]);
      return { ...original, ...encoded, kind: 'at' };
    }
    case 'face':
      return {
        kind: 'face',
        elementId: original?.elementId,
        isSender: original?.isSender,
        faceId: seg.faceId,
        faceText: seg.faceText,
        subType: seg.faceId >= 260 ? FaceSubType.QQ_BUILTIN_NEW : FaceSubType.QQ_BUILTIN_OLD,
      };
    case 'ark': {
      let payload: unknown;
      try {
        payload = JSON.parse(seg.arkData);
      } catch {
        throw new Error('请输入有效的 JSON 卡片。');
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload))
        throw new Error('卡片内容应为一个 JSON 对象。');
      return {
        ...original,
        kind: 'ark',
        arkData: seg.arkData,
        arkSignature: undefined,
      };
    }
    case 'markdown':
      return {
        ...original,
        kind: 'markdown',
        markdownContent: seg.content,
        markdownContent49099: undefined,
        markdownTextSummary: seg.content,
      };
    default:
      return original;
  }
}

export default function LocalMessageEditor({
  elements,
  group,
  user,
  conversation,
  saving,
  onSave,
  onCancel,
}: {
  elements: readonly EditableElement[];
  group: boolean;
  user: User;
  conversation?: Conversation;
  saving: boolean;
  onSave: (elements: EditableElement[]) => Promise<void>;
  onCancel: () => void;
}) {
  const [originals] = useState(
    () =>
      new Map(
        elements.map((element) => {
          const segment = fromElement(element, group);
          return [segment.id, { segment, element }];
        }),
      ),
  );
  const [segs, setSegs] = useState(() => Array.from(originals.values(), ({ segment }) => segment));
  const [error, setError] = useState<string>();
  const self = useMemo(() => person(user), [user]);
  const members = useMemo(
    () => (conversation?.type === 'group' ? conversation.members.map(person) : undefined),
    [conversation],
  );
  const fields = useRef<HTMLFieldSetElement>(null);
  useEffect(() => fields.current?.focus({ preventScroll: true }), []);

  async function save() {
    if (saving) return;
    setError(undefined);
    try {
      const next = segs.flatMap((seg) => {
        const original = originals.get(seg.id);
        const element =
          original?.segment === seg
            ? original.element
            : seg.t === 'reply'
              ? editedReply(seg, group, original)
              : editedElement(seg, original?.element);
        return element ? [element] : [];
      });
      if (!next.length) throw new Error('请至少保留一段消息内容。');
      if (
        next.length === elements.length &&
        next.every((element, index) => element === elements[index])
      ) {
        onCancel();
        return;
      }
      await onSave(next);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  const hasReply = segs.some((seg) => seg.t === 'reply');
  return (
    <div className="weq-mf-inline-editor weq-message-detail-visual-editor">
      <fieldset
        ref={fields}
        className="weq-message-detail-visual-fields"
        aria-label="编辑本地记录"
        disabled={saving}
        tabIndex={-1}
      >
        <MessageSegmentsEditor
          segs={segs}
          kinds={(group ? groupEditableKinds : editableKinds).filter(
            (kind) => kind !== 'reply' || !hasReply,
          )}
          onChange={setSegs}
          onSave={() => void save()}
          self={self}
          members={members}
          senderMode="conversation"
          addBeforeSegments
          renderOpaque={() => <p className="weq-mf-note">保留原始内容</p>}
          tools={
            <>
              <button type="button" className="weq-set-btn" disabled={saving} onClick={onCancel}>
                取消
              </button>
              <button
                type="button"
                className="weq-set-btn weq-set-btn-primary"
                disabled={saving}
                onClick={() => void save()}
              >
                {saving ? '保存中…' : '保存本地记录'}
              </button>
            </>
          }
        />
      </fieldset>
      {error ? (
        <div className="weq-mf-error" role="alert">
          {error}
        </div>
      ) : null}
    </div>
  );
}
