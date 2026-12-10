import { app, nativeImage, type NativeImage, type NotificationConstructorOptions } from 'electron';
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { networkScope } from '@weq/service/network-scope';
import { getAppContext } from './context/app_context';
import { hostDataSaver } from './data_saver';

const MAX_AVATAR_LOOKUPS = 8;
const AVATAR_WAIT_MS = 1200;
const MAX_ICON_SIZE = 192;
const MAX_ICON_FILES = 128;
let activeLookups = 0;
let fileSequence = 0;
let iconDirectory: Promise<string> | undefined;
const iconFiles = new Map<string, Promise<string>>();

type Conversation = { kind: 'c2c' | 'group'; conv: string };
export type ConversationIcon = { image: NativeImage; windowsPath?: string };

export async function conversationNotificationIcon(
  conversation: Conversation,
): Promise<ConversationIcon | undefined> {
  if (activeLookups >= MAX_AVATAR_LOOKUPS) return undefined;
  activeLookups++;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), AVATAR_WAIT_MS);
  });
  const lookup = loadAvatar(conversation)
    .then(async (image) => {
      if (!image) return undefined;
      if (process.platform !== 'win32') return { image };
      const windowsPath = await saveWindowsIcon(image).catch(() => undefined);
      return { image, windowsPath };
    })
    .catch(() => undefined)
    .finally(() => activeLookups--);
  try {
    return await Promise.race([lookup, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export function conversationNotificationOptions(
  notice: { title: string; body: string },
  icon?: ConversationIcon,
): NotificationConstructorOptions {
  if (!icon?.windowsPath) return { ...notice, icon: icon?.image };

  const title = escapeXml(notice.title || notice.body || app.getName());
  const body = notice.title && notice.body ? `<text>${escapeXml(notice.body)}</text>` : '';
  const source = escapeXml(icon.windowsPath);
  // 与 QQ 一样使用系统圆形头像布局，Windows 负责裁剪和显示尺寸。
  const toastXml =
    '<toast><visual><binding template="ToastGeneric">' +
    `<text hint-maxLines="1">${title}</text>${body}` +
    `<image placement="appLogoOverride" hint-crop="circle" src="${source}"/>` +
    '</binding></visual></toast>';
  return { ...notice, toastXml };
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

function saveWindowsIcon(image: NativeImage): Promise<string> {
  const { width, height } = image.getSize();
  const side = Math.min(width, height);
  const square = image.crop({
    x: Math.floor((width - side) / 2),
    y: Math.floor((height - side) / 2),
    width: side,
    height: side,
  });
  const png =
    side > MAX_ICON_SIZE
      ? square.resize({ width: MAX_ICON_SIZE, height: MAX_ICON_SIZE }).toPNG()
      : square.toPNG();
  const key = createHash('sha256').update(png).digest('hex');
  const cached = iconFiles.get(key);
  if (cached) {
    iconFiles.delete(key);
    iconFiles.set(key, cached);
    return cached;
  }

  iconDirectory ??= mkdtemp(join(app.getPath('temp'), 'weq-toast-'))
    .then((directory) => {
      app.once('quit', () => {
        try {
          rmSync(directory, { recursive: true, force: true });
        } catch {
          // 系统可能仍在读取头像。
        }
      });
      return directory;
    })
    .catch((error: unknown) => {
      iconDirectory = undefined;
      throw error;
    });
  const pending = iconDirectory
    .then(async (directory) => {
      const path = join(directory, `${++fileSequence}.png`);
      await writeFile(path, png);
      return path;
    })
    .catch((error: unknown) => {
      if (iconFiles.get(key) === pending) iconFiles.delete(key);
      throw error;
    });
  iconFiles.set(key, pending);
  if (iconFiles.size > MAX_ICON_FILES) {
    const [oldestKey, oldestPath] = iconFiles.entries().next().value!;
    iconFiles.delete(oldestKey);
    // 通知中心会继续引用头像文件，即使横幅已消失。
    void oldestPath.then((path) => rm(path, { force: true })).catch(() => {});
  }
  return pending;
}

function escapeXml(value: string): string {
  return (
    value
      // biome-ignore lint/suspicious/noControlCharactersInRegex: XML 1.0 禁止这些字符。
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/gu, '�')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
  );
}
