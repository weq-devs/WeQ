/**
 * QR-login dialog. Shows the scannable code with a live status line. The
 * account identity (avatar / nickname / uin) shows beneath it for a per-account
 * login, and is hidden in `anonymous` mode (the "登录新的账号" flow).
 */

import type { ReactElement } from 'react';
import { Loader2, X } from 'lucide-react';
import { Modal } from '../../components/Dialog';
import { QqAvatar } from '../../components/QqAvatar';
import { QrImage } from '../../components/QrImage';
import '../../styles/qr-login.css';

export function QrDialog({
  uin,
  name,
  avatarUrl,
  status,
  qrUrl,
  qrImage = null,
  anonymous = false,
  onClose,
}: {
  uin: string;
  name: string;
  avatarUrl: string | null;
  status: string;
  /** 二维码内容（服务端 `QrUrl`）；与 `qrImage` 至少有一个。 */
  qrUrl: string | null;
  /** 服务端直接下发的二维码 PNG（base64，不带 `data:` 前缀）。 */
  qrImage?: string | null;
  /** Hide the account identity (avatar / nickname / uin) — used for the
   *  "登录新的账号" flow where the selected account is irrelevant. */
  anonymous?: boolean;
  onClose: () => void;
}): ReactElement {
  return (
    <Modal
      onClose={onClose}
      labelledBy="weq-qr-title"
      width="min(23.5rem, calc(100vw - 3rem))"
      className="weq-qr-modal"
    >
      <div className="weq-qr-dialog">
        <header className="weq-qr-dialog-head">
          <div>
            <p className="weq-qr-label text-[13px] font-medium">扫码登录</p>
            <h3
              id="weq-qr-title"
              className="weq-display mt-1 text-[21px] font-normal leading-tight"
            >
              QQ 安全验证
            </h3>
          </div>
          <button
            type="button"
            className="weq-qr-close"
            title="关闭扫码登录"
            aria-label="关闭扫码登录"
            onClick={onClose}
          >
            <X size={18} aria-hidden />
          </button>
        </header>
        <div className="weq-qr-dialog-body">
          <div className="weq-qr-frame">
            {/* 优先用服务端直接给的 PNG：异常设备确认时 0x31 应答里的图就是
                用户要扫的那张；没有图再用内容自己生成。 */}
            {qrImage ? (
              <img
                className="weq-qr-bitmap"
                data-privacy-sensitive
                src={`data:image/png;base64,${qrImage}`}
                alt="登录二维码"
                width={154}
                height={154}
              />
            ) : qrUrl ? (
              <QrImage url={qrUrl} size={154} />
            ) : (
              <Loader2
                className="weq-qr-spinner animate-spin"
                size={28}
                strokeWidth={1.7}
                aria-label="正在获取二维码"
              />
            )}
          </div>
          <div className={`weq-qr-profile${anonymous ? ' is-anonymous' : ''}`}>
            {!anonymous && <QqAvatar uin={uin} url={avatarUrl} size={44} />}
            <div className="weq-qr-profile-main">
              <div className="weq-qr-profile-top">
                <div className="weq-qr-name" title={anonymous ? undefined : name}>
                  {anonymous ? '扫码登录新账号' : name}
                </div>
                <div className="weq-qr-status" role="status">
                  {status}
                </div>
              </div>
              <div className="weq-qr-identity">
                {!anonymous && <span className="weq-number">{uin}</span>}
                <span>手机 QQ 扫码{anonymous ? '登录' : '确认'}</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Modal>
  );
}
