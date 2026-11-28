import { type ReactNode, useContext } from 'react';
import type { Conversation, Message, User } from '../im-template/template/types';
import { displayUserName } from '../im-template/template/user';
import { formatBytes } from '../lib/format';
import { SELF_LABEL, selfIdentityValues } from '../lib/selfIdentity';
import {
  FileTransferTipScopeContext,
  ReplyJumpContext,
  type FileTransferTipScope,
} from '../state/messageContext';
import { trpc } from '../trpc/client';
import { GrayTipPerson } from './GrayTipPerson';

interface GrayTipFileRecvMessageProps {
  conversation?: Conversation;
  message?: Message;
  user?: User;
  element: {
    type: 'grayTipFileRecv';
    data?: {
      fileName?: string;
      fileSize?: number;
      fileToken?: string;
    };
  };
}

export function GrayTipFileRecvMessage({
  element,
  conversation,
  message,
  user,
}: GrayTipFileRecvMessageProps) {
  const scope = useContext(FileTransferTipScopeContext);
  const { fileName, fileSize, fileToken } = element.data ?? {};
  if (!fileName) return null;
  const tipSeq = Number(message?.msgSeq);
  const tipId = message?.msgId;
  if (
    scope &&
    conversation?.id === scope.conv &&
    message?.conversationId === scope.conv &&
    !message.forwardSnapshot &&
    fileToken &&
    tipId &&
    /^-?[1-9]\d{0,19}$/.test(tipId) &&
    Number.isInteger(tipSeq) &&
    tipSeq > 0 &&
    tipSeq <= 0xffffffff
  ) {
    return (
      <ResolvedFileTransferTip
        input={{ ...scope, tipId, tipSeq }}
        conversation={conversation}
        user={user}
        fileName={fileName}
        fileSize={fileSize}
      />
    );
  }
  return <FileTransferTipLine fileName={fileName} fileSize={fileSize} />;
}

function ResolvedFileTransferTip({
  input,
  conversation,
  user,
  fileName,
  fileSize,
}: {
  input: FileTransferTipScope & { tipId: string; tipSeq: number };
  conversation: Conversation;
  user?: User;
  fileName: string;
  fileSize?: number;
}) {
  const jumpToMessage = useContext(ReplyJumpContext);
  const { data: original } = trpc.account.fileTransferTipOriginal.useQuery(input, {
    staleTime: 30_000,
    retry: false,
    trpc: { abortOnUnmount: true },
  });
  let prefix: ReactNode;
  if (
    conversation.type === 'direct' &&
    (original?.direction === 'self' || original?.direction === 'peer')
  ) {
    const peer = conversation.otherUser;
    const name = displayUserName(peer);
    if (name) {
      const peerPerson = (
        <GrayTipPerson
          identities={selfIdentityValues(peer)}
          name={name}
          conversation={conversation}
        />
      );
      const selfPerson = user ? (
        <GrayTipPerson identities={selfIdentityValues(user)} name={SELF_LABEL} user={user} />
      ) : (
        SELF_LABEL
      );
      const [receiver, sender] =
        original.direction === 'self' ? [peerPerson, selfPerson] : [selfPerson, peerPerson];
      prefix = (
        <>
          {receiver}接收了{sender}发送的文件
        </>
      );
    }
  }
  return (
    <FileTransferTipLine
      fileName={fileName}
      fileSize={fileSize}
      prefix={prefix}
      onJump={
        original
          ? () => void jumpToMessage({ msgId: original.msgId, seq: original.msgSeq })
          : undefined
      }
    />
  );
}

function FileTransferTipLine({
  fileName,
  fileSize,
  prefix = '文件传输完成',
  onJump,
}: {
  fileName: string;
  fileSize?: number;
  prefix?: ReactNode;
  onJump?: () => void;
}) {
  const size = fileSize ? formatBytes(fileSize) : '';

  return (
    <div className="weq-graytip text-center text-xs py-2">
      <span>{prefix} </span>
      {onJump ? (
        <button
          type="button"
          className="weq-graytip-accent weq-graytip-message-link"
          title="跳转到原文件消息"
          onClick={(event) => {
            event.stopPropagation();
            onJump();
          }}
        >
          {fileName}
        </button>
      ) : (
        <span className="weq-graytip-accent">{fileName}</span>
      )}
      {size ? (
        <span className="px-1">
          (<span className="weq-number weq-number-inherit">{size}</span>)
        </span>
      ) : null}
    </div>
  );
}
