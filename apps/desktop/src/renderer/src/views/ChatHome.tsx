import { calendarParts } from '@weq/time';
/**
 * 聊天页门面（无选中会话时的落地页）——「个性装扮」版。
 *
 * 素材全部取自 `settings.homeDress`（bootstrap 阶段写入的快照，见 user_config.ts），
 * 装扮快照只读；头像走本地优先链路并在主页重新聚焦时复核。四层自下而上（部件本体在 components/dressPieces，与他人的
 * 个性主页共用）：
 *
 *   ① 背景：名片装扮。有视频就播视频、否则用静图；两者都无则整层不渲染，透出主题画布。
 *   ② 浮屏：方形小图从上方随机位置旋转下落，同一时刻 2–4 个。没有就不飘。
 *   ③ 头像：挂件 PNG（实测是 APNG，浏览器自己会动）覆在头像外圈；没有挂件时退回原来的
 *     波浪环。
 *   ④ 个性标签：半透明圆片，入场时与头像完全重叠，随后展开到四周较远处并持续浮动；
 *     标签、问候语与一言按全局主页偏好独立显示。
 *
 * 有背景时整页文字改用亮色 + 阴影（名片多是深色照片），故 `.is-onphoto` 一档。
 */

import { useEffect, useMemo, useState } from 'react';
import { DEFAULT_HOME_SETTINGS } from '@weq/service/home-settings';
import { AvatarOrb, CardBackdrop, ScreenRain, TagRing } from '../components/dressPieces';
import { dressUrl, qqShowUrl } from '../lib/resourceUrl';
import { useContactQqShow } from '../hooks/useContactCard';
import { useViewState } from '../state/view';
import { useThemeStore } from '../state/theme';
import { trpc } from '../trpc/client';
import '../styles/home-layout.css';

interface Verse {
  text: string;
  from: string;
}

const EMPTY_VERSES: Verse[] = [];

/** 按当前时刻给中文问候语（全站界面文案用中文，不混英文招呼）。 */
function greetWord(): string {
  const h = calendarParts(Date.now())!.hour;
  if (h < 5) return '夜深了';
  if (h < 11) return '早上好';
  if (h < 13) return '中午好';
  if (h < 18) return '下午好';
  if (h < 23) return '晚上好';
  return '夜深了';
}

/**
 * 一言打字机。取随机一句逐字打出，打完即定格——光标继续闪烁、
 * 句子不再切换。随机性来自后端每次进首页重新洗牌（verses[0] 即随机）。
 */
function HitokotoTicker({ verse }: { verse: Verse }) {
  const [display, setDisplay] = useState('');
  const [showFrom, setShowFrom] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;

    const chars = [...verse.text];
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      setDisplay(verse.text);
      setShowFrom(true);
      return undefined;
    }
    setShowFrom(false);
    setDisplay('');
    let i = 0;

    const typeChar = (): void => {
      if (cancelled) return;
      i += 1;
      setDisplay(chars.slice(0, i).join(''));
      if (i < chars.length) {
        timer = setTimeout(typeChar, 58 + Math.random() * 52);
      } else {
        setShowFrom(true);
      }
    };

    timer = setTimeout(typeChar, 280);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [verse.text, verse.from]);

  return (
    <div className="weq-chathome-hitokoto">
      <p className="weq-chathome-verse">
        <span className="weq-chathome-verse-measure" aria-hidden>
          {verse.text}
          <span className="weq-chathome-caret" />
        </span>
        <span>
          {display}
          <span className="weq-chathome-caret" aria-hidden />
        </span>
      </p>
      <p className={`weq-chathome-from${showFrom && verse.from ? ' is-shown' : ''}`}>
        {verse.from ? `—— ${verse.from}` : ''}
      </p>
    </div>
  );
}

export function ChatHome({
  nickname,
  avatarUrl: selfAvatarUrl = null,
}: {
  nickname: string;
  avatarUrl?: string | null;
}) {
  // 订阅深浅色:被拦截的会员广告占位图按主题换图,主题切换时 URL 要重建重拉。
  useThemeStore((s) => s.resolved);
  const settings = trpc.bootstrap.getSettings.useQuery(undefined, { refetchOnWindowFocus: false });
  const home = settings.data?.home ?? DEFAULT_HOME_SETTINGS;
  const uin = useViewState((s) => s.openedUin) ?? '';
  const qqShow = useContactQqShow(uin, home.preferQqShow);
  const showSource =
    home.preferQqShow && qqShow.data?.hasShow && qqShow.data.displayStatus === 1 && qqShow.data.url
      ? qqShowUrl(qqShow.data.url, qqShow.data.expiresAt)
      : '';
  const [loadedShow, setLoadedShow] = useState('');
  const [failedShow, setFailedShow] = useState('');
  const showReady = Boolean(showSource && loadedShow === showSource && failedShow !== showSource);
  const dressQuery = trpc.account.getHomeDress.useQuery(undefined, {
    refetchOnWindowFocus: false,
    // 首次进入时 fetchHomeDress 可能还在后台写入，轮询直到拿到数据
    refetchInterval: (data) => (data ? false : 2000),
  });
  const dress = dressQuery.data;
  const tags = home.showTags ? (dress?.tags ?? []) : [];

  const wantHitokoto = home.showHitokoto && !!settings.data?.home;
  const hitokoto = trpc.account.sampleHitokoto.useQuery(
    { count: 40 },
    { enabled: wantHitokoto, refetchOnMount: 'always', refetchOnWindowFocus: false },
  );

  // 配置刚变更而新抽样尚未返回时，也不能短暂展示已屏蔽的缓存句子。
  const verses = hitokoto.data ?? EMPTY_VERSES;
  const visibleVerses = useMemo(() => {
    const blocked = home.blockedWords.map((word) => word.toLowerCase());
    return verses.filter(
      (verse) =>
        !blocked.some((word) => `${verse.text}\n${verse.from}`.toLowerCase().includes(word)),
    );
  }, [verses, home.blockedWords]);
  const name = nickname?.trim() || '';

  const widgetUrl = dressUrl(dress?.widgetUrl ?? '');
  const cardUrl = dressUrl(dress?.cardUrl ?? '');
  const cardVideoUrl = dressUrl(dress?.cardVideoUrl ?? '');
  const screenUrl = dressUrl(dress?.screenUrl ?? '');
  const hasBackdrop = Boolean(cardUrl || cardVideoUrl);

  return (
    <section
      className={`weq-chathome weq-anim-fade${hasBackdrop ? ' is-onphoto' : ''}${
        tags.length > 0 ? ' has-tag-ring' : ''
      }`}
    >
      <CardBackdrop imageUrl={cardUrl} videoUrl={cardVideoUrl} />
      {screenUrl && <ScreenRain src={screenUrl} />}

      <div className="weq-chathome-content">
        <div className="weq-chathome-inner">
          <div className="weq-chathome-hero">
            <div className="weq-chathome-stage">
              {!showReady && (
                <AvatarOrb
                  avatarUrl={selfAvatarUrl}
                  nickname={name}
                  widgetUrl={widgetUrl}
                  refreshOnFocus
                />
              )}
              {showSource && failedShow !== showSource && (
                <img
                  key={showSource}
                  className="weq-chathome-qqshow"
                  src={showSource}
                  alt={name ? `${name}的 QQ 秀` : 'QQ 秀'}
                  hidden={!showReady}
                  draggable={false}
                  onLoad={() => setLoadedShow(showSource)}
                  onError={() => setFailedShow(showSource)}
                />
              )}
              <TagRing tags={tags} radiusPad={32} contained />
            </div>
            {home.showGreeting && (
              <h1 className="weq-chathome-greet">
                <span className="weq-chathome-greet-hi">{greetWord()}</span>
                {name ? <span className="weq-chathome-greet-name">{name}</span> : null}
              </h1>
            )}
          </div>

          {wantHitokoto && visibleVerses[0] && (
            <HitokotoTicker
              key={`${visibleVerses[0].text}\n${visibleVerses[0].from}`}
              verse={visibleVerses[0]}
            />
          )}
        </div>
      </div>
    </section>
  );
}
