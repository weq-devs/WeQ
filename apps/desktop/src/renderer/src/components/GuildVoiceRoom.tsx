/**
 * 频道语音房间（只读）。
 *
 * 展示在线成员和麦克风/摄像头/屏幕共享状态，页面可见时按服务端建议间隔轮询。
 * 不建立实时音视频连接——收发音频要另接 Qrtc/TRTC 信令，超出只读面板的范围。
 */

import { Mic, MicOff, MonitorUp, Users, Video } from 'lucide-react';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '../../../shared/router';
import { QqAvatar } from './QqAvatar';
import '../styles/guild-voice.css';

type GuildOutput = inferRouterOutputs<AppRouter>['account']['guild'];
export type GuildVoiceRoom = GuildOutput['voice'];
type Member = GuildVoiceRoom['members'][number];

const countFormat = new Intl.NumberFormat();

function MemberCard({ member }: { member: Member }) {
  return (
    <li className="weq-guild-voice-member" data-on-mic={member.onMic || undefined}>
      <div className="weq-guild-voice-avatar">
        <QqAvatar url={member.avatarUrl} size={44} />
        {member.onMic && <span className="weq-guild-voice-speaking" aria-hidden />}
      </div>
      <strong title={member.name}>{member.name}</strong>
      <div className="weq-guild-voice-flags">
        <span
          title={member.onMic ? '已开麦' : '未开麦'}
          aria-label={member.onMic ? '已开麦' : '未开麦'}
        >
          {member.onMic ? <Mic size={13} aria-hidden /> : <MicOff size={13} aria-hidden />}
        </span>
        {member.cameraOn && (
          <span title="摄像头已开" aria-label="摄像头已开">
            <Video size={13} aria-hidden />
          </span>
        )}
        {member.screenSharing && (
          <span title="正在共享屏幕" aria-label="正在共享屏幕">
            <MonitorUp size={13} aria-hidden />
          </span>
        )}
      </div>
    </li>
  );
}

export function GuildVoiceRoomView({
  room,
  loading,
  failed,
  onRetry,
}: {
  room: GuildVoiceRoom | undefined;
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
}) {
  if (failed && !room) {
    return (
      <div className="weq-guild-voice-empty" role="status">
        <p>语音房间加载失败</p>
        <button type="button" className="weq-channel-button" onClick={onRetry}>
          重试
        </button>
      </div>
    );
  }
  if (!room) {
    return (
      <div className="weq-guild-voice-empty" role="status">
        {loading ? '正在加载语音房间…' : '语音房间暂时没有成员'}
      </div>
    );
  }
  // 成员列表可能被展示阈值折叠，取本地统计与服务端计数中较大的一个。
  const online = Math.max(
    room.members.filter((member) => member.onMic).length,
    room.userNum.openMic,
  );
  return (
    <section className="weq-guild-voice" aria-label="语音房间成员">
      <header className="weq-guild-voice-summary">
        <span>
          <Users size={15} aria-hidden />
          <strong>{countFormat.format(room.userNum.players)}</strong> 人在房间
        </span>
        <span>
          <Mic size={15} aria-hidden />
          <strong>{countFormat.format(online)}</strong> 人在麦
        </span>
        {room.userNum.queue > 0 && <span>排队 {countFormat.format(room.userNum.queue)} 人</span>}
        {room.userNum.viewers > 0 && (
          <span>旁听 {countFormat.format(room.userNum.viewers)} 人</span>
        )}
      </header>
      {room.members.length === 0 ? (
        <div className="weq-guild-voice-empty" role="status">
          房间当前没有在线成员
        </div>
      ) : (
        <ul className="weq-guild-voice-grid">
          {room.members.map((member) => (
            <MemberCard key={member.tinyId || member.name} member={member} />
          ))}
        </ul>
      )}
      <p className="weq-guild-voice-note">只读视图：不加入语音、不发送音频。</p>
    </section>
  );
}
