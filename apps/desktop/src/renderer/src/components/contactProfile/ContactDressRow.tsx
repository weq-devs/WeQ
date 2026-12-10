import type { ProfilePerson } from '../../hooks/useContactCard';
import { useContactDress } from '../../hooks/useContactCard';
import { dressUrl } from '../../lib/resourceUrl';
import { useDataSaver } from '../../lib/dataSaver';
import { useMediaLoadAction } from '../../hooks/useMediaLoadAction';
import { ContactRow } from './ContactRow';
import { openMediaPreview } from '../mediaPreviewStore.shared';
import { Film } from 'lucide-react';
import { DressImage } from '../DressImage';
import { MediaLoadingRing } from '../TransferRing';

/** 主三类之外可折叠展示的上限 —— 再多就只在 title 里列出。 */
const EXTRA_VISIBLE_LIMIT = 4;

function ContactDressTile({
  kind,
  name,
  label,
  url,
}: {
  /** 类别名（名片 / 头像挂件 / 浮屏 / 来电 …），作为卡片上的小标题。 */
  kind: string;
  /** 这一款装扮的名字（对方没设时为默认文案）。 */
  name: string;
  /** 无障碍与预览标题用的完整描述。 */
  label: string;
  url: string;
}) {
  const deferred = useDataSaver((state) => state.enabled && !state.behavior.dataSaverDress);
  const media = useMediaLoadAction(dressUrl(url), label, deferred);

  return (
    <figure className="weq-contact-dress-tile">
      <button
        type="button"
        className="weq-media-frame weq-contact-dress-thumb"
        title={media.label}
        aria-label={media.label}
        aria-busy={media.loading || undefined}
        onClick={(event) => {
          const ownerDocument = event.currentTarget.ownerDocument;
          media.activate(() => {
            openMediaPreview({
              items: [{ key: url, kind: 'image', src: media.src, title: label }],
              ownerDocument,
            });
          });
        }}
      >
        <DressImage
          placeholder
          reuseRemoteCache
          src={media.src}
          alt={label}
          loading={media.loading ? 'eager' : 'lazy'}
          onLoad={media.onLoad}
          onLoadFailed={media.onError}
        />
        {media.hint || media.loading ? (
          <span className="weq-media-load-hint" aria-hidden>
            {media.loading ? <MediaLoadingRing /> : media.hint}
          </span>
        ) : null}
      </button>
      <figcaption className="weq-contact-dress-caption">
        <span className="weq-contact-dress-kind">{kind}</span>
        <span className="weq-contact-dress-name" title={name}>
          {name}
        </span>
      </figcaption>
    </figure>
  );
}

/** 真实装扮素材网格：主三类（名片 / 挂件 / 浮屏）+ 来电、戳一戳等额外类别。 */
export function ContactDressRow({ person }: { person: ProfilePerson }) {
  const query = useContactDress(person.identityValue);
  const data = query.data;
  const main = [
    { kind: '名片', name: data?.cardName, url: data?.cardUrl },
    { kind: '头像挂件', name: data?.widgetName, url: data?.widgetUrl },
    { kind: '浮屏', name: data?.screenName, url: data?.screenUrl },
  ].filter((item): item is { kind: string; name: string; url: string } => Boolean(item.url));
  const extras = (data?.extras ?? [])
    .filter((item) => Boolean(item.previewUrl))
    .map((item) => ({
      kind: item.kind,
      name: item.name || '默认装扮',
      url: item.previewUrl,
    }));
  const video = data?.cardVideoUrl;
  if (!main.length && !extras.length && !video) return null;

  const shownExtras = extras.slice(0, EXTRA_VISIBLE_LIMIT);
  const hiddenExtras = extras.slice(EXTRA_VISIBLE_LIMIT);
  const hiddenHint = hiddenExtras.map((item) => `${item.kind} · ${item.name}`).join('\n');

  return (
    <ContactRow label="个性装扮">
      <div className="weq-contact-dress-assets">
        {main.map((item) => (
          <ContactDressTile
            key={`${item.kind}:${item.url}`}
            kind={item.kind}
            name={item.name || '默认装扮'}
            label={`${item.kind}·${item.name || '默认装扮'}`}
            url={item.url}
          />
        ))}
        {shownExtras.map((item) => (
          <ContactDressTile
            key={`${item.kind}:${item.url}`}
            kind={item.kind}
            name={item.name}
            label={`${item.kind}·${item.name}`}
            url={item.url}
          />
        ))}
        {hiddenExtras.length ? (
          <span className="weq-contact-dress-more" title={hiddenHint}>
            +{hiddenExtras.length}
          </span>
        ) : null}
        {video ? (
          <figure className="weq-contact-dress-tile">
            <button
              type="button"
              className="weq-contact-dress-thumb is-video"
              title="查看名片视频"
              aria-label="查看名片视频"
              onClick={() =>
                openMediaPreview({
                  items: [{ key: video, kind: 'video', src: dressUrl(video), title: '名片视频' }],
                })
              }
            >
              <Film size={24} />
            </button>
            <figcaption className="weq-contact-dress-caption">
              <span className="weq-contact-dress-kind">名片视频</span>
              <span className="weq-contact-dress-name">动态名片</span>
            </figcaption>
          </figure>
        ) : null}
      </div>
    </ContactRow>
  );
}
