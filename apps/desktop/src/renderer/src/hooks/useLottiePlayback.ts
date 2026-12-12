import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { AnimationItem } from 'lottie-web';
import { useTabActive } from '../components/RetainedTabs.shared';
import { useRenderDocument } from '../lib/renderDocument';
import { useNearViewport } from './useNearViewport';

export function useLottieActive(
  container: RefObject<HTMLElement | null>,
  enabled = true,
  rootMargin?: string,
) {
  const { near } = useNearViewport(container, { enabled, rootMargin });
  const tabActive = useTabActive();
  const document = useRenderDocument();
  const [documentVisible, setDocumentVisible] = useState(document.visibilityState !== 'hidden');
  useEffect(() => {
    if (!enabled) return;
    const update = () => setDocumentVisible(document.visibilityState !== 'hidden');
    update();
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, [document, enabled]);
  return enabled && near && tabActive && documentVisible;
}

/** 挂件等持续动画离屏暂停，保留播放器与当前帧。 */
export function useLottiePlayback(container: RefObject<HTMLElement | null>, enabled = true) {
  const visible = useLottieActive(container, enabled);
  const active = useRef(false);
  const current = useRef<{ animation?: AnimationItem; finished: boolean }>({ finished: false });
  const sync = useCallback(() => {
    const { animation, finished } = current.current;
    if (!animation) return;
    if (active.current && !finished) animation.play();
    else animation.pause();
  }, []);
  const complete = useCallback(() => {
    // 骰子等交互表情的最终结果停在末帧，重新可见不能把它再次启动。
    current.current.finished = true;
  }, []);
  const bindAnimation = useCallback(
    (animation?: AnimationItem) => {
      const previous = current.current.animation;
      if (previous === animation) return;
      previous?.removeEventListener('complete', complete);
      previous?.pause();
      current.current = { animation, finished: false };
      animation?.addEventListener('complete', complete);
      sync();
    },
    [complete, sync],
  );

  useLayoutEffect(() => {
    active.current = visible;
    sync();
  }, [visible, sync]);
  useEffect(() => () => bindAnimation(), [bindAnimation]);

  return bindAnimation;
}
