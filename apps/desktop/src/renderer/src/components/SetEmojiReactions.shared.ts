import { fadeRemovedSurface } from '../lib/surfaceExit';
import { prefersReducedMotion, surfaceMotionTiming } from '../lib/surfaceMotion';

/** 只在本次操作被消息读回确认后，给对应表情一次反馈。 */
export function animateReactionConfirmation(
  row: HTMLElement | null | undefined,
  code: string,
  isSet: boolean,
  remaining: boolean,
) {
  const button = row?.querySelector<HTMLElement>(`[data-weq-reaction-code="${CSS.escape(code)}"]`);
  if (!row || !button?.animate || !button.getClientRects().length || prefersReducedMotion(button))
    return;

  if (!remaining) {
    const scroll = row.closest('.message-scroll');
    if (scroll) {
      const { top, bottom } = button.getBoundingClientRect();
      const viewport = scroll.getBoundingClientRect();
      if (top < viewport.top || bottom > viewport.bottom) return;
    }
    fadeRemovedSurface(button, {
      pinToViewport: true,
      canShow: () => row.isConnected,
      prepare: (_source, snapshot) => {
        snapshot.querySelector('.msg-reaction-loading')?.remove();
        snapshot.querySelector('.msg-reaction-count')?.classList.remove('is-loading');
        snapshot.animate([{ transform: 'none' }, { transform: 'scale(0.76) translateY(3px)' }], {
          duration: 120,
          easing: 'ease-in',
          fill: 'both',
        });
      },
    });
    return;
  }

  const face = button.querySelector('.face-emoji, .msg-reaction-raw');
  const count = button.querySelector('.msg-reaction-count-value');
  const id = 'weq-reaction-confirmation';
  for (const element of [face, count]) {
    for (const animation of element?.getAnimations() ?? []) {
      if (animation.id === id) animation.cancel();
    }
  }
  face?.animate(
    isSet
      ? [
          { transform: 'scale(0.91, 0.8)', easing: 'ease-out' },
          { transform: 'scale(1.16, 1.15)', offset: 0.44, easing: 'ease-out' },
          { transform: 'scale(0.99)', offset: 0.78, easing: 'ease-out' },
          { transform: 'none' },
        ]
      : [
          { transform: 'scale(0.80)', opacity: 0.64 },
          { transform: 'none', opacity: 1 },
        ],
    { id, duration: isSet ? 190 : 150, easing: isSet ? 'linear' : surfaceMotionTiming.easing },
  );
  count?.animate(
    [
      { transform: `translateY(${isSet ? 6 : -6}px)`, opacity: 0.22 },
      { transform: 'none', opacity: 1 },
    ],
    { id, duration: 190, easing: surfaceMotionTiming.easing },
  );
}
