import { useEffect, useRef, useState } from 'react';
import { dressUrl } from '../../lib/resourceUrl';
import { prepareOneShotApng } from '../../lib/oneShotApng';
import { trpc } from '../../trpc/client';
import { Avatar } from './primitives';
import type { User } from './types';

const MAX_EFFECT_BYTES = 8 * 1024 * 1024;

export function GroupJoinEffect({
  binding,
  groupId,
  user,
}: {
  binding: { expectedAccountUin: string; expectedAccountConfigId: string };
  groupId: string;
  user: User;
}) {
  const [effectId, setEffectId] = useState<number | null>(null);
  const [playing, setPlaying] = useState<{
    id: number;
    url: string;
    duration: number;
  } | null>(null);
  const played = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  trpc.account.groupJoinEffect.useSubscription({ ...binding, groupId }, { onData: setEffectId });

  useEffect(() => {
    if (!effectId || played.current) return;
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (motion.matches) return;
    const abort = new AbortController();
    const signal = abort.signal;
    const source = dressUrl(
      `https://tianquan.gtimg.cn/groupMall/item/${effectId}/new_preview_effect.png`,
    );
    let objectUrl: string | undefined;
    const hide = () => {
      window.clearTimeout(timer.current);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      setPlaying(null);
    };
    const onMotionChange = () => {
      if (!motion.matches) return;
      abort.abort();
      hide();
    };
    motion.addEventListener('change', onMotionChange);
    void fetch(source, { signal })
      .then(async (response) => {
        if (!response.ok || Number(response.headers.get('Content-Length')) > MAX_EFFECT_BYTES)
          return;
        const bytes = await response.arrayBuffer();
        if (signal.aborted || bytes.byteLength > MAX_EFFECT_BYTES) return;
        const duration = prepareOneShotApng(bytes);
        objectUrl = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
        setPlaying({ id: effectId, url: objectUrl, duration });
      })
      .catch(() => {});
    return () => {
      abort.abort();
      motion.removeEventListener('change', onMotionChange);
      window.clearTimeout(timer.current);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [effectId]);

  if (!playing || playing.id !== effectId) return null;
  const finish = () => {
    URL.revokeObjectURL(playing.url);
    setPlaying(null);
  };
  return (
    <div className="weq-group-join-effect" aria-hidden="true">
      <Avatar
        name={user.displayName}
        avatarUrl={user.avatarUrl}
        seed={user.id}
        resolution="small"
      />
      <span>进入群聊</span>
      <img
        className="weq-group-join-effect-animation"
        src={playing.url}
        alt=""
        onLoad={() => {
          played.current = true;
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(finish, playing.duration);
        }}
        onError={finish}
      />
    </div>
  );
}
