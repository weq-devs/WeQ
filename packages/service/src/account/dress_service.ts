/**
 * 装扮服务统一入口 — 组合配置管理和共享缓存。
 *
 * 这是 {@link DressConfigService} 和 {@link DressSharedCache} 的门面（Facade），
 * 对外提供统一的装扮操作接口，内部协调配置写入和资源下载。
 *
 * 历史上的旧实现 {@link DressInstallService} 已删除，接口保持兼容。
 */

import type { BubbleSkin } from './bubble_skin';
import {
  DressConfigService,
  type DressScope,
  type DressScopeKind,
  type DressScopes,
  type DressBackgroundSource,
} from './dress_config';
import type { DressConfig } from './dress_config';
import type { PreferencePersistence } from '../common/shared_preferences';
import { DressSharedCache, type FontDerived, type FontFx } from './dress_shared_cache';
import type { TrpcNative } from '@weqbot/protocol';
import type { NtHelperBinding } from '@weq/native';
import type { DressIndexKind } from './dress_index';

/** 已装的一款字体（兼容旧接口）。 */
export interface InstalledFont {
  itemId: number;
  name: string;
  previewUrl?: string;
  family: string;
  file: string;
  /**
   * 产出这份产物的**渲染戳**：宿主转换链版本与 native 字体链版本合成的一个数（见
   * {@link DressSharedCache.fontDerived}）。渲染侧把它拼进字体 URL：升级后产物被就地
   * 重做时 URL 跟着变，浏览器才会丢掉旧 face 重新取。
   */
  deriveVersion: number;
  /** `eimg` 炫彩帧（按画布尺寸分好组）；字体里没有 `eimg` 时为 null。 */
  fx: FontFx | null;
  /** SFNT `hhea` 行高与 `unitsPerEm` 的比值。 */
  lineHeightEm?: number;
}

/**
 * 已装的一款挂件。
 *
 * 除了商城元数据，还带上动画 sidecar 的时间轴（frameCount/frameTimeMs/repeat）——
 * 渲染侧据此直接拼 `weq-media://dresspendant?id=<id>&frame=<n>` 逐帧动画，不必为生效
 * 的挂件再发一次 resolveMsgDecoration 查询。
 */
export interface InstalledWidget {
  itemId: number;
  name: string;
  previewUrl?: string;
  frameCount: number;
  frameTimeMs: number;
  repeat: number;
}

/** 装扮清单（兼容旧接口）。 */
export interface DressManifest {
  bubbles: BubbleSkin[];
  fonts: InstalledFont[];
  widgets: InstalledWidget[];
  activeBubble: number;
  activeFont: number;
  activeWidget: number;
  scope: DressScope;
  scopes?: DressScopes;
  background: DressBackgroundSource;
  backgroundFile: string;
  widgetId: string;
  backgroundOpacity: number;
  widgetOpacity: number;
}

/**
 * 装扮服务。
 *
 * 内部分层：
 *  - {@link DressConfigService}：账号配置（哪些已装、当前用哪款）。
 *  - {@link DressSharedCache}：全局共享资源（下载、解析、存储）。
 */
export class DressService {
  constructor(
    private readonly config: DressConfigService,
    private readonly cache: DressSharedCache,
  ) {}

  /**
   * 读取装扮清单（兼容旧接口）。
   *
   * 从配置文件读取 itemId 列表，再从共享缓存加载完整 BubbleSkin。
   */
  read(): DressManifest {
    const cfg = this.config.read();

    // 气泡：从共享缓存加载完整 BubbleSkin，补充商城元数据。
    const bubbles: BubbleSkin[] = [];
    for (const itemId of cfg.installedBubbles) {
      const skin = this.cache.getBubbleSkin(itemId);
      if (skin) {
        const meta = cfg.bubbleMeta[itemId];
        bubbles.push({
          ...skin,
          name: meta?.name,
          previewUrl: meta?.previewUrl,
        });
      }
    }

    // 字体：从共享缓存推导路径（+ sidecar 里的派生版本 / 炫彩帧几何）。
    const fonts: InstalledFont[] = [];
    for (const itemId of cfg.installedFonts) {
      const derived = this.cache.fontDerived(itemId);
      if (derived) {
        const meta = cfg.fontMeta[itemId];
        fonts.push({
          name: meta?.name ?? '',
          previewUrl: meta?.previewUrl,
          // itemId / family / deriveVersion / fx 都来自 derived（family 就是
          // fontFamilyFor(itemId)，见 DressSharedCache.fontDerived）。
          ...derived,
        });
      }
    }

    // 挂件：从共享缓存读动画 sidecar（缓存被清 → 条目随之消失，active 指向落空，
    // 渲染侧会回退到 QQ 自己的挂件，可接受的降级）。
    const widgets: InstalledWidget[] = [];
    for (const itemId of cfg.installedWidgets) {
      const sidecar = this.cache.getPendantSidecar(itemId);
      if (!sidecar) continue;
      const meta = cfg.widgetMeta[itemId];
      widgets.push({
        itemId,
        name: meta?.name ?? '',
        previewUrl: meta?.previewUrl,
        frameCount: sidecar.frameCount,
        frameTimeMs: sidecar.frameTimeMs,
        repeat: sidecar.repeat,
      });
    }

    return {
      bubbles,
      fonts,
      widgets,
      activeBubble: cfg.activeBubble,
      activeFont: cfg.activeFont,
      activeWidget: cfg.activeWidget,
      scope: cfg.scope,
      scopes: cfg.scopes,
      background: cfg.background,
      backgroundFile: this.config.getBackgroundFile() ?? '',
      widgetId: cfg.widgetId,
      backgroundOpacity: cfg.backgroundOpacity,
      widgetOpacity: cfg.widgetOpacity,
    };
  }

  /**
   * 把一款气泡的资源下载到共享缓存 —— **不写「已装」清单**。
   *
   * 与 {@link installBubble} 的唯一区别:install 是「用户显式安装」语义(下载 + 记录到
   * 账号已装清单),fetch 只保证资源在本地可用(消息 40801 逐条渲染的按需下载、导出
   * 补全),不改变账号的已装状态。两类调用方混用 install 是「已装」被被动填充的根源。
   *
   * 下载链只有一条:本地离线 bundle(zip) → 在线 protocol(zip),不再有商城 material /
   * CDN static-all 直链(见 dress_shared_cache 的 installBubble)。
   */
  async fetchBubble(itemId: number): Promise<BubbleSkin | null> {
    return this.cache.installBubble(itemId);
  }

  /** fetch 版字体:同上 —— 只把 ttf 拿到共享缓存,不写「已装」清单。 */
  async fetchFont(itemId: number): Promise<FontDerived> {
    return this.cache.installFont(itemId, '');
  }

  /**
   * 升级后的全量字体体检：把共享缓存 `fonts/` 里**所有**字体产物（不只是「已装」的款）
   * 按当前转换链对一遍版本，落后的就地重解（离线优先）。每次 WeQ 发版后第一次开账号
   * 跑一遍，靠 `fonts/.sweep.json` 去重；见 {@link DressSharedCache.refreshAllFonts}。
   *
   * @returns 真正重做了的款数（0 = 不用推前端）
   */
  async sweepFontCache(): Promise<number> {
    return this.cache.refreshAllFonts();
  }

  /**
   * 升级后的自愈：把「已装」的那些字体产物重新派生一遍（转换链版本对不上的）。
   *
   * 账号打开时后台跑一次即可，**不阻塞启动**：缓存里还留着旧产物，用它渲染是正常的，
   * 重新派生完成后推一次 `dressChanged` 前端就会换成新产物（彩色表 / 炫彩帧）。
   *
   * 逐条消息（40801）/ 导出 / 年度报告里那些非「已装」的字体不走这里 —— 它们每次按需
   * fetch 都会发现版本对不上并就地重做（见 DressSharedCache.installFont）。
   *
   * @returns 真正重做了的款数（0 = 缓存已经都是当前版本，不必推前端）
   */
  async refreshDerived(): Promise<number> {
    const cfg = this.config.read();
    const ids = new Set<number>([...cfg.installedFonts, cfg.activeFont].filter((id) => id > 0));
    let refreshed = 0;
    for (const itemId of ids) {
      if (this.cache.isFontDerived(itemId)) continue;
      try {
        await this.cache.installFont(itemId, '');
        // 看落地结果而不是返回值：渲染戳是合成数，比不了单个版本号。
        if (this.cache.isFontDerived(itemId)) refreshed += 1;
      } catch {
        // 单款重做失败不打断其余款，也不影响启动。
      }
    }
    return refreshed;
  }

  /**
   * 安装一款气泡（显式安装:下载资源 + 标记已装）。
   */
  async installBubble(
    itemId: number,
    meta?: { name?: string; previewUrl?: string },
  ): Promise<BubbleSkin | null> {
    // 1. 下载/解析资源到共享缓存。
    const skin = await this.fetchBubble(itemId);
    if (!skin) return null;

    // 2. 标记已装 + 记录商城元数据。
    this.config.markBubbleInstalled(itemId, meta);

    // 3. 返回补充了商城元数据的完整 BubbleSkin。
    return { ...skin, name: meta?.name, previewUrl: meta?.previewUrl };
  }

  /**
   * 安装一款字体（显式安装:下载资源 + 标记已装）。
   */
  async installFont(itemId: number, name: string, previewUrl?: string): Promise<InstalledFont> {
    // 1. 下载/转换资源到共享缓存。
    const { family, file, deriveVersion, fx, lineHeightEm } = await this.fetchFont(itemId);

    // 2. 标记已装 + 记录商城元数据。
    this.config.markFontInstalled(itemId, { name, previewUrl });

    return { itemId, name, previewUrl, family, file, deriveVersion, fx, lineHeightEm };
  }

  /**
   * 解析头像挂件动画帧。
   */
  async resolvePendantAnimation(itemId: number) {
    return this.cache.resolvePendantAnimation(itemId);
  }

  /**
   * 安装一款挂件：下载动画帧到共享缓存 + 标记已装。
   *
   * 与气泡不同，挂件的商城条目不带 material —— 资源解析只有「本地离线 bundle →
   * protocol 换链」两级（见 dress_shared_cache 的 resolvePendantAnimation），失败时
   * 如实报错，不做猜测式回退（那是消息 40801 逐条解析的兜底，对「已装清单」没有意义）。
   */
  async installWidget(itemId: number, name: string, previewUrl?: string): Promise<InstalledWidget> {
    const sidecar = await this.cache.resolvePendantAnimation(itemId);
    if (!sidecar) {
      throw new Error(
        '下载挂件需要登录该账号的 QQ 客户端（挂件动画帧只能通过在线实例换取）—— 可能该款已下架',
      );
    }
    this.config.markWidgetInstalled(itemId, { name, previewUrl });
    return {
      itemId,
      name,
      previewUrl,
      frameCount: sidecar.frameCount,
      frameTimeMs: sidecar.frameTimeMs,
      repeat: sidecar.repeat,
    };
  }

  /**
   * 判断某款装扮资源是否已在本地缓存（「下载本地未缓存装扮资源」关闭时，
   * 导出装扮只带已缓存的部分，不再走在线换链）。
   */
  hasLocal(kind: 'bubble' | 'font' | 'widget', itemId: number): boolean {
    if (kind === 'bubble') return Boolean(this.cache.getBubbleSkin(itemId));
    if (kind === 'font') return Boolean(this.cache.fontFile(itemId));
    return Boolean(this.cache.getPendantSidecar(itemId));
  }

  localBubble(itemId: number): BubbleSkin | null {
    return this.cache.getBubbleSkin(itemId);
  }
  prepareMessageRendering(): Promise<void> {
    return this.cache.prepareMessageRendering();
  }
  messageBubble(itemId: number) {
    return this.cache.messageBubble(itemId);
  }
  indexResources() {
    return this.cache.indexResources();
  }
  indexRevision() {
    return this.cache.indexRevision();
  }
  retryIndex(kind: DressIndexKind) {
    return this.cache.retryIndex(kind);
  }
  localPendant(itemId: number) {
    return this.cache.getPendantSidecar(itemId);
  }

  /** 切换生效的装扮。 */
  setActive(kind: 'bubble' | 'font' | 'widget', itemId: number): DressManifest {
    this.config.setActive(kind, itemId);
    return this.read();
  }

  /** 切换作用范围。 */
  setScope(scope: DressScope, kind?: DressScopeKind): DressManifest {
    this.config.setScope(scope, kind);
    return this.read();
  }

  /** 设置自定义背景图。 */
  setCustomBackground(sourcePath: string): DressManifest {
    this.config.setCustomBackground(sourcePath);
    return this.read();
  }

  /** 切换背景来源。 */
  setBackground(source: DressBackgroundSource): DressManifest {
    this.config.setBackground(source);
    return this.read();
  }

  /** 设置背景不透明度。 */
  setBackgroundOpacity(opacity: number): DressManifest {
    this.config.setBackgroundOpacity(opacity);
    return this.read();
  }

  setWidgetOpacity(opacity: number): DressManifest {
    this.config.setWidgetOpacity(opacity);
    return this.read();
  }

  /** 选一款浮屏挂件。 */
  setWidget(widgetId: string): DressManifest {
    this.config.setWidget(widgetId);
    return this.read();
  }

  /** 自定义背景图的路径。 */
  backgroundFile(): string | null {
    return this.config.getBackgroundFile();
  }

  /** 已装字体的 ttf 路径。 */
  fontFile(itemId: number): string | null {
    return this.cache.fontFile(itemId);
  }

  /** 字体的完整派生信息（路径 + 派生版本 + 炫彩帧），未装返回 null。 */
  fontDerived(itemId: number): FontDerived | null {
    return this.cache.fontDerived(itemId);
  }

  /** 字体炫彩动画的某一帧（`frame` 从 1 开始）。 */
  fontFrameFile(itemId: number, frame: number): string | null {
    return this.cache.fontFrameFile(itemId, frame);
  }

  /** 已装气泡的本地九宫格 PNG 路径。 */
  bubbleFile(itemId: number): string | null {
    return this.cache.bubbleFile(itemId);
  }

  /** 已装气泡整泡帧动画的某一帧。 */
  bubbleFrameFile(itemId: number, frame: number): string | null {
    return this.cache.bubbleFrameFile(itemId, frame);
  }

  /** 挂件帧动画的某一帧。 */
  pendantFrameFile(itemId: number, frame: number): string | null {
    return this.cache.pendantFrameFile(itemId, frame);
  }

  /** 一款气泡的原始 config.json 字节（导出装扮打包用）。 */
  bubbleConfig(itemId: number, localOnly = false): Promise<Buffer | null> {
    return this.cache.bubbleConfigFile(itemId, localOnly);
  }

  /** 一款挂件的静态底图路径（动画帧拿不到时的兜底）。 */
  pendantStaticFile(itemId: number, localOnly = false): Promise<string | null> {
    return this.cache.pendantStaticFile(itemId, localOnly);
  }

  /**
   * 准备 QQ 正在用的装扮资源，不自动启用本地覆盖或背景。
   */
  async syncFromQq(own: {
    bubbleId?: number;
    bubbleName?: string;
    bubblePreviewUrl?: string;
    fontId?: number;
    fontName?: string;
    fontPreviewUrl?: string;
    widgetId?: number;
    widgetName?: string;
    widgetPreviewUrl?: string;
    chatBgUrl?: string;
  }): Promise<void> {
    const cfg = this.config.read();

    if (own.bubbleId && !cfg.installedBubbles.includes(own.bubbleId)) {
      try {
        await this.installBubble(own.bubbleId, {
          name: own.bubbleName,
          previewUrl: own.bubblePreviewUrl,
        });
      } catch {
        // 静默失败，不打断启动。
      }
    }

    if (own.fontId && !cfg.installedFonts.includes(own.fontId)) {
      try {
        await this.installFont(own.fontId, own.fontName ?? '', own.fontPreviewUrl);
      } catch {
        // 静默失败，不打断启动。
      }
    }

    // 挂件只补未安装资源，不改变当前选择；下载失败不打断启动。
    if (own.widgetId && !cfg.installedWidgets.includes(own.widgetId)) {
      try {
        await this.installWidget(own.widgetId, own.widgetName ?? '', own.widgetPreviewUrl);
      } catch {
        // 静默失败，不打断启动。
      }
    }
  }

  /**
   * 补下自己在 QQ 里正在用的字体（monitor 后台补偿）。
   */
  async ensureOwnFont(itemId: number, name: string): Promise<void> {
    if (!itemId || this.fontFile(itemId)) return;
    try {
      await this.installFont(itemId, name);
    } catch {
      // 静默失败。
    }
  }
}

/**
 * 创建装扮服务（工厂函数）。
 *
 * @param nt TrpcNative 实例（发 OIDB 包）。
 * @param ntHelper NtHelperBinding 实例（字体转换 / 离线 bundle 索引）。
 * @param configDir 背景资源目录（宿主使用 `config/appearance/`）。
 * @param sharedCacheDir 全局共享缓存目录（如 `cache/dress_shared/`）。
 * @param resolvePid 获取在线 QQ pid 的函数。
 */
export function createDressService(
  nt: TrpcNative,
  ntHelper: NtHelperBinding,
  configDir: string,
  sharedCacheDir: string,
  resolvePid: () => number,
  preferences?: PreferencePersistence<DressConfig>,
): DressService {
  const config = new DressConfigService(configDir, preferences);
  const cache = new DressSharedCache(nt, ntHelper, sharedCacheDir, resolvePid);
  return new DressService(config, cache);
}
