import { Copy, ExternalLink, Loader2, MessageCircle, X } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import projectGroupQr from '@resources/img/WeQ_qr.jpg';
import {
  PROJECT_GROUP_CODE,
  PROJECT_GROUP_NAME,
  PROJECT_GROUP_SHARE_URL,
} from '../../../../shared/project_groups';
import { openExternalLink } from '../../lib/openExternalLink';
import { CopyButton } from '../CopyButton';
import { Modal } from '../Dialog';
import { useTabActive } from '../RetainedTabs.shared';
import { useToast } from '../Toast.shared';

export type ProjectGroupFeedbackProps = {
  onOpenJoinedProjectGroup?: (isActive: () => boolean) => Promise<boolean>;
};

export function ProjectGroupFeedback({ onOpenJoinedProjectGroup }: ProjectGroupFeedbackProps) {
  const titleId = useId();
  const active = useTabActive();
  const activity = useRef(active);
  activity.current = active;
  const pushToast = useToast((state) => state.push);
  const [checking, setChecking] = useState(false);
  const [showJoin, setShowJoin] = useState(false);

  const openFeedbackGroup = async (button: HTMLButtonElement) => {
    if (!onOpenJoinedProjectGroup) {
      setShowJoin(true);
      return;
    }
    const isActive = () => button.isConnected && activity.current;
    setChecking(true);
    try {
      if (!(await onOpenJoinedProjectGroup(isActive)) && isActive()) setShowJoin(true);
    } catch (error) {
      if (!isActive()) return;
      pushToast({
        tone: 'warning',
        title: '暂时无法确认是否已加入交流群',
        detail: error instanceof Error ? error.message : String(error),
      });
      setShowJoin(true);
    } finally {
      if (button.isConnected) setChecking(false);
    }
  };

  const openGroupLink = async () => {
    try {
      const result = await openExternalLink(PROJECT_GROUP_SHARE_URL);
      if (!result.ok) throw new Error(result.error);
    } catch {
      pushToast({
        tone: 'error',
        title: '无法打开 QQ 加群链接',
        detail: '可用手机 QQ 扫码，或复制群号后在 QQ 中搜索。',
      });
    }
  };

  return (
    <>
      <button
        type="button"
        className="weq-help-bug-action"
        disabled={checking}
        aria-busy={checking}
        onClick={(event) => void openFeedbackGroup(event.currentTarget)}
      >
        <span className="weq-help-bug-action-ico is-qq">
          {checking ? (
            <Loader2 size={16} className="weq-help-log-spin" aria-hidden />
          ) : (
            <MessageCircle size={16} aria-hidden />
          )}
        </span>
        <span>
          <strong>在 QQ 群提出</strong>
          <small>前往 {PROJECT_GROUP_NAME}</small>
        </span>
      </button>
      {active && showJoin ? (
        <Modal
          presentation="popover"
          centered
          labelledBy={titleId}
          width="min(22rem, calc(100vw - 3rem))"
          onClose={() => setShowJoin(false)}
        >
          <div className="weq-join-group">
            <header className="weq-join-group-head">
              <h2 className="weq-join-group-title" id={titleId}>
                加入 {PROJECT_GROUP_NAME}
              </h2>
              <button
                type="button"
                className="weq-dialog-x weq-feedback-group-close"
                aria-label="关闭"
                onClick={() => setShowJoin(false)}
              >
                <X size={16} aria-hidden />
              </button>
            </header>
            <div className="weq-join-group-body">
              <img
                className="weq-feedback-group-qr"
                src={projectGroupQr}
                width={1127}
                height={1393}
                alt={`${PROJECT_GROUP_NAME}二维码，群号 ${PROJECT_GROUP_CODE}`}
              />
            </div>
            <footer className="weq-join-group-foot">
              <CopyButton text={PROJECT_GROUP_CODE} className="weq-action-soft weq-join-group-btn">
                <Copy size={14} aria-hidden />
                复制群号
              </CopyButton>
              <button
                type="button"
                className="weq-action-primary weq-join-group-btn"
                onClick={() => void openGroupLink()}
              >
                <ExternalLink size={14} aria-hidden />
                点击进群
              </button>
            </footer>
          </div>
        </Modal>
      ) : null}
    </>
  );
}
