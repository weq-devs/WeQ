import type { ArkData } from './arkCards';

type GiftArt = { image?: string; background?: string };

export type GiftArk =
  | {
      kind: 'direct';
      name: string;
      message: string;
      closed: GiftArt;
      preview: GiftArt;
      animationUrls: string[];
    }
  | {
      kind: 'group';
      name: string;
      recipient: string;
      count?: number;
      score?: number;
      allMembers: boolean;
      art: GiftArt;
    };

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function natural(value: unknown): number | undefined {
  if (typeof value !== 'number' && !/^\d+$/.test(text(value))) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

/** Ark 同时用完整 URL 和 qzonestyle 根路径。聊天素材统一走 HTTPS。 */
export function giftAssetUrl(value: unknown): string | undefined {
  const source = text(value);
  if (!/^https?:\/\//i.test(source) && !/^\/(?!\/)/.test(source)) return undefined;
  try {
    const url = new URL(source, 'https://qzonestyle.gtimg.cn');
    const host = url.hostname;
    if (
      url.port ||
      url.username ||
      url.password ||
      (host !== 'gtimg.cn' && !host.endsWith('.gtimg.cn'))
    )
      return undefined;
    url.protocol = 'https:';
    url.hash = '';
    return url.href;
  } catch {
    return undefined;
  }
}

export function resolveGiftArk(data: ArkData | null): GiftArk | null {
  const app = data?.app;
  if (app !== 'com.tencent.giftmall.giftark' && app !== 'com.tencent.qzone.qungift') return null;
  const gift = record(data?.meta?.giftData);
  if (!gift) return null;
  const name = text(gift.giftName);
  if (app === 'com.tencent.qzone.qungift') {
    const client = record(gift.dataForClient);
    return {
      kind: 'group',
      name,
      recipient: text(gift.receiverNick),
      count: natural(gift.count),
      score: natural(gift.score),
      allMembers: client?.GiftType === '1' || client?.GiftType === 1,
      art: { image: giftAssetUrl(gift.giftImg), background: giftAssetUrl(gift.bgImg) },
    };
  }

  const message = text(gift.giftMsg) || text(gift.desc);
  return {
    kind: 'direct',
    name,
    message: message === name ? '' : message,
    closed: {
      image: giftAssetUrl(gift.unopenIconUrl),
      background: giftAssetUrl(gift.arkBgUrl),
    },
    preview: {
      image: giftAssetUrl(gift.openIconUrl),
      background: giftAssetUrl(gift.arkGuestBgUrl),
    },
    animationUrls: [
      ...new Set([giftAssetUrl(gift.lottieUrl), giftAssetUrl(gift.giftZipUrl)]),
    ].filter((url): url is string => url !== undefined),
  };
}

export function giftArkTitle(gift: GiftArk): string {
  return gift.kind === 'group' && (gift.count ?? 0) > 1
    ? `${gift.name || '礼物'} ×${gift.count}`
    : gift.name;
}

export function giftArkSummary(gift: GiftArk): string {
  const label = gift.kind === 'group' ? '[群礼物]' : '[礼物]';
  return [label, giftArkTitle(gift)].filter(Boolean).join(' ');
}

export function giftArkDetail(gift: GiftArk): string {
  if (gift.kind === 'direct') return gift.message;
  const recipient = gift.allMembers ? '全体成员' : gift.recipient;
  return recipient ? `送给 ${recipient}` : '';
}
