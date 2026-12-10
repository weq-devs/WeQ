import { nativeImage, type NativeImage } from 'electron';
import { readFile } from 'node:fs/promises';
import { networkScope } from '@weq/service/network-scope';
import { getAppContext } from './context/app_context';
import { hostDataSaver } from './data_saver';

const MAX_AVATAR_LOOKUPS = 8;
const AVATAR_WAIT_MS = 1200;
const ICON_SIZE = 96;
let activeLookups = 0;

type Conversation = { kind: 'c2c' | 'group'; conv: string };

export async function conversationNotificationIcon(
  conversation: Conversation,
): Promise<NativeImage | undefined> {
  if (activeLookups >= MAX_AVATAR_LOOKUPS) return undefined;
  activeLookups++;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), AVATAR_WAIT_MS);
  });
  const lookup = loadAvatar(conversation)
    .then((image) => (image && process.platform === 'win32' ? roundIcon(image) : image))
    .catch(() => undefined)
    .finally(() => activeLookups--);
  try {
    return await Promise.race([lookup, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function loadAvatar({ kind, conv }: Conversation): Promise<NativeImage | undefined> {
  const { account, services, bootstrap } = getAppContext();
  if (!services) return undefined;
  const numeric = /^[1-9]\d*$/.test(conv);
  const avatars = services.avatarResource;
  const local = await (kind === 'group'
    ? avatars.resolveByUin('group', conv, 'small')
    : numeric
      ? avatars.resolveByUin('user', conv, 'small')
      : avatars.resolveByUid('user', conv, 'small')
  ).catch(() => null);
  if (local) {
    const data = await readFile(local).catch(() => undefined);
    if (data) {
      const image = nativeImage.createFromBuffer(data);
      if (!image.isEmpty()) return image;
    }
  }

  if (!bootstrap || getAppContext().services !== services) return undefined;
  const uin = numeric ? conv : String(account?.uidMap.uinByUid(conv) ?? '');
  if (!/^[1-9]\d*$/.test(uin)) return undefined;
  const url =
    kind === 'group'
      ? `https://p.qlogo.cn/gh/${uin}/${uin}/100`
      : `https://thirdqq.qlogo.cn/g?b=sdk&s=100&nk=${uin}`;
  const restricted = await hostDataSaver();
  const { data } = await networkScope.run(
    { restricted, intent: 'prefetch', resource: 'avatar' },
    () => bootstrap.avatarCache.get(url),
  );
  const image = nativeImage.createFromBuffer(data);
  return image.isEmpty() ? undefined : image;
}

/** Electron 的 Windows 通知默认以方形显示图标，裁成圆形后仍走原生布局和点击事件。 */
function roundIcon(image: NativeImage): NativeImage {
  const { width, height } = image.getSize();
  const side = Math.min(width, height);
  const square = image.crop({
    x: Math.floor((width - side) / 2),
    y: Math.floor((height - side) / 2),
    width: side,
    height: side,
  });
  const size = Math.min(side, ICON_SIZE);
  const bitmap = square.resize({ width: size, height: size }).toBitmap();
  const radius = size / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const distance = Math.hypot(x + 0.5 - radius, y + 0.5 - radius);
      const coverage = Math.max(0, Math.min(1, radius + 0.5 - distance));
      if (coverage === 1) continue;
      const offset = (y * size + x) * 4;
      for (let channel = offset; channel < offset + 4; channel++) {
        bitmap[channel] = Math.round(bitmap[channel]! * coverage);
      }
    }
  }
  return nativeImage.createFromBitmap(bitmap, { width: size, height: size });
}
