import { Gift } from 'lucide-react';
import { useState } from 'react';
import { giftArkDetail, giftArkTitle, type GiftArk } from '@weq/service/ark-cards';
import { giftImageUrl } from '../../lib/resourceUrl';
import { prefersReducedMotion } from '../../lib/surfaceMotion';
import { GiftArkAnimation } from './GiftArkAnimation';
import '../../styles/gift-ark.css';

function GiftArt({ image, background }: { image?: string; background?: string }) {
  const [failedImage, setFailedImage] = useState('');
  return (
    <>
      {background ? (
        <img
          key={background}
          className="weq-ark-gift-bg"
          src={giftImageUrl(background)}
          alt=""
          loading="lazy"
          onError={(event) => {
            event.currentTarget.hidden = true;
          }}
        />
      ) : null}
      {image && failedImage !== image ? (
        <img
          key={image}
          className="weq-ark-gift-image"
          src={giftImageUrl(image)}
          alt=""
          loading="lazy"
          onError={() => setFailedImage(image)}
        />
      ) : (
        <Gift className="weq-ark-gift-fallback" size={32} aria-hidden />
      )}
    </>
  );
}

export function GiftArkContent({ gift }: { gift: GiftArk }) {
  const [preview, setPreview] = useState(false);
  const [play, setPlay] = useState(0);
  const [playback, setPlayback] = useState<'idle' | 'loading' | 'playing' | 'failed'>('idle');
  const detail = giftArkDetail(gift);
  const direct = gift.kind === 'direct';
  const art = direct ? (preview ? gift.preview : gift.closed) : gift.art;
  const image =
    art.image ?? (direct ? (preview ? gift.closed.image : gift.preview.image) : undefined);
  const canPlay = direct && gift.animationUrls.length > 0;
  const active = playback === 'loading' || playback === 'playing';

  function startPlayback(trigger: HTMLElement) {
    if (!canPlay || prefersReducedMotion(trigger)) return;
    setPlay((previous) => previous + 1);
    setPlayback('loading');
  }

  return (
    <>
      <div className="weq-ark-body-compact weq-ark-gift-body">
        <div className="weq-ark-gift-text">
          <div className="weq-ark-title">
            {giftArkTitle(gift) || (direct ? 'QQ 礼物' : '群礼物')}
          </div>
          {detail && (preview || !direct) ? (
            <div className="weq-ark-gift-message" data-privacy-sensitive>
              {detail}
            </div>
          ) : null}
          {gift.kind === 'group' && gift.score ? (
            <div className="weq-ark-desc">
              {gift.allMembers ? '活力值' : '积分'} +{gift.score}
            </div>
          ) : null}
        </div>
        <div className="weq-ark-gift-art" aria-hidden>
          <div className="weq-ark-gift-poster" data-playing={playback === 'playing'}>
            <GiftArt image={image} background={art.background} />
          </div>
          {direct && preview && active ? (
            <GiftArkAnimation key={play} urls={gift.animationUrls} onState={setPlayback} />
          ) : null}
        </div>
      </div>
      {direct ? (
        <div className="weq-ark-gift-controls">
          <button
            type="button"
            className="weq-set-btn"
            aria-expanded={preview}
            onClick={(event) => {
              event.stopPropagation();
              if (preview) setPlayback('idle');
              else startPlayback(event.currentTarget);
              setPreview(!preview);
            }}
          >
            {preview ? '收起预览' : '预览礼物'}
          </button>
          {preview && canPlay ? (
            <button
              type="button"
              className="weq-set-btn weq-ark-gift-replay"
              disabled={active}
              onClick={(event) => {
                event.stopPropagation();
                startPlayback(event.currentTarget);
              }}
            >
              {playback === 'failed' ? '重试动效' : '重播动效'}
            </button>
          ) : null}
          {playback === 'failed' || playback === 'loading' ? (
            <span className="weq-ark-desc" role="status">
              {playback === 'failed' ? '动效暂无法播放' : '正在加载动效…'}
            </span>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
