/**
 * 全局装扮注入。
 *
 * 之前样式只在 DressUpView 挂载时才注入,于是「不打开装扮页气泡就不显示」—— 这里把
 * 读清单 + 注入提到 MainView 层,进主界面就生效。装扮页只负责改清单,改完
 * invalidate `dressup.getState`,同一份 query 让这个 hook 重新注入。
 */

import { useEffect, useInsertionEffect } from 'react';
import type {
  DressConversation,
  DressConversationEntry,
  DressManifest,
  InstalledFont,
  ResolvedWidget,
} from '@weq/service';
import { trpc } from '../trpc/client';
import {
  applyDressSkin,
  applyDressSkinPreloaded,
  toFontFxSkin,
  type FontFxSkin,
} from '../lib/dressSkin';
import { dressBackgroundUrl, dressFontUrl, dressUrl, isVideoBackground } from '../lib/resourceUrl';
import { seedMessageBubbles, messageBubble } from '../lib/messageBubbles';

/**
 * 从清单里挑出生效的挂件,翻成渲染要的形状(与 service 的 ResolvedWidget 同构)。
 *
 * 挂件是安装时下载好的逐帧动画,帧数/时间轴就在清单条目里 —— 不需要再发一次
 * resolveMsgDecoration 查询,拼 `dressPendantFrameUrl` 就能播。清单里条目缺失
 * (缓存被清等)时返回 null,调用方回退到 QQ 自己的静态挂件。
 */
export function activeWidgetFromManifest(manifest: DressManifest): ResolvedWidget | null {
  const w = manifest.widgets.find((x) => x.itemId === manifest.activeWidget);
  if (!w?.frameCount) return null;
  return {
    animated: true,
    itemId: w.itemId,
    frameCount: w.frameCount,
    frameTimeMs: w.frameTimeMs,
    repeat: w.repeat,
  };
}

/**
 * 生效字体的炫彩素材(没选字体 / 该款没有 `eimg` 时 null)。
 *
 * 气泡的炫彩层要挂在**行**上,而「挂不挂」得量完气泡尺寸才知道 —— 量在组件里做,
 * 所以这份数据要广播给所有气泡(见 ActiveWidgetProvider 的 ActiveFontFxContext)。
 */
export function activeFontFxFromManifest(manifest: DressManifest): FontFxSkin | null {
  const font = manifest.fonts.find((f) => f.itemId === manifest.activeFont);
  return font ? toFontFxSkin(font) : null;
}

/** 从清单里挑出生效的那两款,翻成注入层要的形状。 */
function activeSkins(manifest: DressManifest) {
  const bubble = manifest.bubbles.find((b) => b.itemId === manifest.activeBubble) ?? null;
  const font = manifest.fonts.find((f) => f.itemId === manifest.activeFont) ?? null;
  return {
    bubble: bubble
      ? {
          itemId: bubble.itemId,
          slice: bubble.slice,
          imageSize: bubble.imageSize,
          configuredPatch: bubble.configuredPatch,
          transparentInsets: bubble.transparentInsets,
          frameInsets: bubble.frameInsets,
          textColor: bubble.textColor,
          linkColor: bubble.linkColor,
          localFile: bubble.localFile,
          baseImage: messageBubble(bubble.itemId)?.baseImage,
          animationFrameCount: bubble.animationFrameCount,
          animationFrameTimeMs: bubble.animationFrameTimeMs,
          animationRepeat: bubble.animationRepeat,
        }
      : null,
    font: font ? fontSkinCss(font) : null,
  };
}

/**
 * 清单里的一款字体 → 注入层要的形状。
 *
 * `deriveVersion` 两头都要用：url 里的版本戳（升级后浏览器重新取 ttf / 帧图）和
 * `preloadFont` 的重新注册判据。所以它进 url，也留在结构里（见 lib/dressSkin）。
 */
function fontSkinCss(font: InstalledFont) {
  return {
    itemId: font.itemId,
    fontUrl: dressFontUrl(font.itemId, font.deriveVersion),
    deriveVersion: font.deriveVersion,
    fx: font.fx ?? null,
    lineHeightEm: font.lineHeightEm,
  };
}

/** 把清单里生效的那几款翻成 CSS 并注入(同步,不等资源)。 */
export function syncDressSkin(manifest: DressManifest | undefined): void {
  if (!manifest) return;
  const { bubble, font } = activeSkins(manifest);
  applyDressSkin(
    bubble,
    font,
    activeWidgetFromManifest(manifest),
    manifest.scopes ?? manifest.scope,
  );
}

/**
 * 同上,但先把图片 / 字体 / 挂件帧拉齐再注入。
 *
 * 切换装扮时用这条:调用方 await 它,加载态就能盖住「资源到齐」为止的全过程,
 * 而不是在样式注入前就收工、把重排甩给用户看(见 lib/dressSkin 的说明)。
 */
export function syncDressSkinPreloaded(manifest: DressManifest | undefined): Promise<void> {
  if (!manifest) return Promise.resolve();
  const { bubble, font } = activeSkins(manifest);
  return applyDressSkinPreloaded(
    bubble,
    font,
    activeWidgetFromManifest(manifest),
    manifest.scopes ?? manifest.scope,
  );
}

/** 进主界面就读清单并注入。装扮页共用同一份 query,所以两边不会重复请求。 */
export function useDressSkin(): void {
  const utils = trpc.useUtils();
  const state = trpc.account.dressup.getState.useQuery(undefined, {
    refetchOnWindowFocus: false,
    staleTime: 60_000,
  });
  const manifest = state.data?.manifest;
  const cachedBubbles = state.data?.cachedBubbles;

  // 开机同步(把手机 QQ 正在用的那两款装上)是网络往返,必然比首屏这次查询晚几秒。
  // 不听这个推送的话,界面会拿着空清单一直等到 staleTime 过期 —— 表现为「已装 0」
  // 且聊天页没气泡,而清单其实早就写好了。
  trpc.account.dressup.onChanged.useSubscription(undefined, {
    onData: (event) => {
      void utils.account.dressup.getState.invalidate();
      if (event.appearanceOnly) return;
      // 逐条消息（40801）的装扮也在 react-query 里（staleTime: Infinity）——升级后
      // 字体产物被就地重做时，那些条目还挂着旧的派生版本号，不重解析就会一直用旧 ttf。
      // 服务侧对这些 itemId 有内存缓存，重复解析不会重新下载/转换。
      void utils.account.dressup.resolveMsgDecoration.invalidate();
    },
  });

  useInsertionEffect(() => {
    seedMessageBubbles(cachedBubbles);
    syncDressSkin(manifest);
  }, [manifest, cachedBubbles]);
  useEffect(() => () => applyDressSkin(null, null, null), []);
}

/**
 * 聊天背景 + 浮屏挂件的当前选择。
 *
 * 与 {@link useDressSkin} 共用同一份 query(react-query 会去重),所以多处调用不会
 * 多打接口。背景走 DOM 而不是注入 CSS —— 它需要一个真实的层来叠挂件动画。
 *
 * 背景分图片与视频两条:`imageUrl` 当底图画,`videoUrl` 交给 `<video>` 循环播。二者
 * 互斥 —— 一个背景不会既是图又是视频,调用方不必在两份都非空时做取舍。
 */
export function useChatBackdrop(conversation?: DressConversation) {
  const state = trpc.account.dressup.getState.useQuery(undefined, {
    refetchOnWindowFocus: false,
    staleTime: 60_000,
  });

  const overrides = conversation
    ? state.data?.conversationOverrides?.[`${conversation.kind}:${conversation.conv}`]
    : undefined;
  return resolveChatBackdrop(state.data?.manifest, state.data?.own.chatBgUrl ?? '', overrides);
}

export function resolveChatBackdrop(
  manifest: DressManifest | undefined,
  qqBackground: string,
  override?: DressConversationEntry,
) {
  const background = override?.background;
  const screen = override?.screen;
  const source = background === 'off' ? 'none' : (background?.source ?? manifest?.background);
  const file =
    background && background !== 'off'
      ? background.source === 'custom'
        ? background.file
        : ''
      : manifest?.backgroundFile;

  let imageUrl = '';
  let videoUrl = '';
  if (source === 'qq') {
    // QQ 同款走 CDN 代理(主进程落盘缓存),不占本地空间,换了手机上的背景这边跟着变。
    // QQ 那边的聊天背景只有图,所以永远进 imageUrl。
    imageUrl = dressUrl(qqBackground);
  } else if (source === 'custom' && file) {
    // 文件名固定,所以拿路径当 stamp 穿透浏览器缓存(见 dressBackgroundUrl)。
    // `backgroundFile` 在清单里是**绝对路径**,后缀即真实格式。
    const url = dressBackgroundUrl(
      file,
      override && background ? { kind: override.kind, conv: override.conv } : undefined,
    );
    if (isVideoBackground(file)) videoUrl = url;
    else imageUrl = url;
  }

  return {
    imageUrl,
    videoUrl,
    widgetId: screen === 'off' ? '' : (screen?.widgetId ?? manifest?.widgetId ?? ''),
    backgroundOpacity:
      (background && background !== 'off' ? background.opacity : manifest?.backgroundOpacity) ?? 1,
    widgetOpacity: (screen && screen !== 'off' ? screen.opacity : manifest?.widgetOpacity) ?? 1,
    backgroundFollowsGlobal: background === undefined,
    widgetFollowsGlobal: screen === undefined,
  };
}
