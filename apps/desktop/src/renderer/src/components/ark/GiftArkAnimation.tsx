import { useEffect, useRef } from 'react';
import type { AnimationItem } from 'lottie-web';
import { useLottiePlayback } from '../../hooks/useLottiePlayback';
import { mediaUrl } from '../../lib/resourceUrl';

type Playback = 'idle' | 'playing' | 'failed';

async function animationData(urls: string[], signal: AbortSignal): Promise<unknown> {
  for (const src of urls) {
    try {
      const response = await fetch(
        mediaUrl('gift', { src, v: 'animation', intent: 'interactive' }),
        {
          signal,
        },
      );
      if (response.ok) return await response.json();
    } catch {
      signal.throwIfAborted();
    }
  }
  throw new Error('礼物动效加载失败');
}

export function GiftArkAnimation({
  urls,
  onState,
}: {
  urls: string[];
  onState: (state: Playback) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const bind = useLottiePlayback(container);

  useEffect(() => {
    const loading = new AbortController();
    let player: AnimationItem | undefined;
    const fail = () => {
      if (!loading.signal.aborted) onState('failed');
    };
    void Promise.all([
      import('lottie-web/build/player/lottie_light'),
      animationData(urls, loading.signal),
    ])
      .then(([{ default: lottie }, data]) => {
        if (loading.signal.aborted || !container.current) return;
        player = lottie.loadAnimation({
          container: container.current,
          renderer: 'svg',
          loop: false,
          autoplay: false,
          animationData: data,
        });
        player.addEventListener('DOMLoaded', () => {
          if (!loading.signal.aborted) onState('playing');
        });
        player.addEventListener('complete', () => {
          if (!loading.signal.aborted) onState('idle');
        });
        player.addEventListener('data_failed', fail);
        player.addEventListener('error', fail);
        bind(player);
      })
      .catch(fail);
    return () => {
      loading.abort();
      bind();
      player?.destroy();
    };
  }, [bind, onState, urls]);

  return <div ref={container} className="weq-ark-gift-animation" />;
}
