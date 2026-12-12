/**
 * Render View Model — defines simplified, front-end-friendly Element shapes.
 */

import { decodeElement, decodeUrlVerify, ElementType, messageFontSizeEffect } from '@weq/codec';
import type { DecodedDress } from '@weqbot/protocol';
import type {
  Element,
  TextElement,
  PicElement,
  FileElement,
  VideoElement,
  PttElement,
  FaceElement,
  ReplyElement,
  GrayTipRevokeElement,
  GrayTipPokeElement,
  GrayTipGroupElement,
  GrayTipXmlElement,
  ArkElement,
  MfaceElement,
  MarkdownElement,
  MultiMsgElement,
  InlineKeyboardElement,
  CallElement,
  WalletElement,
  OnlineFileElement,
  OnlineFolderElement,
  EmojiBounceElement,
  QqDynamicElement,
  ShareLocationElement,
  GrayTipFileRecvElement,
  GrayTipTempSessionElement,
  UnknownElement,
  AtElement,
  UrlVerifyInfo,
} from '@weq/codec';

export function renderProtocolMessageDecoration(dress: DecodedDress) {
  const fontSize = messageFontSizeEffect(dress);
  if (!dress.bubble && !dress.font && !dress.widget && !fontSize) return undefined;
  return {
    bubbleId: dress.bubble,
    fontId: dress.font,
    widgetId: dress.widget,
    ...(fontSize && {
      fontId1Raw: dress.fontId1Raw,
      fontId2Raw: dress.fontId2Raw,
    }),
    ...(dress.fontSizeRaw !== undefined && { fontSizeRaw: dress.fontSizeRaw }),
  };
}

/** Common metadata fields moved inside the 'data' property. */
interface BaseRenderData {
  /** Original SDK element retained for native-history projections and export. */
  nativeElement?: unknown;
  elementId?: bigint;
  isSender?: boolean;
  subType?: number;
  /**
   * Export-only: relative path of this media inside the export bundle
   * (e.g. `media/image/xxx.jpg`). Absent in the live app; set by the exporter
   * (`annotateExportPaths`) just before serialization so output files reference
   * the bundled media.
   *
   * Named `exportPath` and not `localPath` on purpose: some elements carry a
   * wire-level `localPath` of their own (PIC / FACE tag 45004 — the file's
   * absolute path in QQ's own cache, see {@link RenderFaceElement}), and one key
   * holding both meanings meant the exporter overwrote the cache path. Two
   * meanings, two names: `localPath` = on this machine, `exportPath` = in the
   * bundle.
   */
  exportPath?: string;
}

export interface RenderTextElement {
  type: 'text';
  data: BaseRenderData & {
    textContent: string;
    /**
     * QQ 服务端扫描链接时自己抓好的元数据（wire tag 45112 的嵌套结构）。只有约
     * 三成带链接的消息带得全（标题/封面/站点）；带了前端就直接画卡片，不必再
     * 自己出网抓一次。
     */
    urlVerify?: UrlVerifyInfo;
  };
}

export interface RenderAtElement {
  type: 'at';
  data: BaseRenderData & {
    textContent: string;
    atTargetUid?: string;
  };
}

export interface RenderPicElement {
  type: 'pic';
  data: BaseRenderData & {
    fileName: string;
    fileSize: number;
    imgWidth: number;
    imgHeight: number;
    imgType: number;
    isOriginal: boolean;
    /**
     * 图片内容的 md5（32 位小写 hex）—— 元素的 45424 大写 hex，缺了就用 45406 的
     * 二进制 MD5 现转。
     *
     * 这是「同一张图」的稳定身份：灯箱 OCR 与导出批量 OCR 各跑一遍时靠它共享结果
     * （见 `common/ocr_cache.ts`），也是安卓 chatpic 备份的寻址键。
     */
    md5?: string;
    /** CDN download token; used to fetch the image when it isn't on disk. */
    fileToken: string;
    /** Upload/processing time (unix seconds). */
    uploadTime: number;
    /** Upload timestamp (unix seconds). */
    uploadTimestamp: number;
    /** File TTL in seconds; CDN expiry ≈ uploadTimestamp + fileTTL. */
    fileTTL: number;
    thumbnailUrl?: string;
    // previewUrl: string;
    /** CDN path for the original image, including older rkey-less images. */
    originalUrl: string;
    summary: string[];
    // cdnHost: string;
    filePath?: string;
    localPath?: string;
    /** QQ 本地图片消息的闪照标志，或在线协议的 commonElem serviceType=3。 */
    isFlash?: boolean;
    // picTransferState?: number;
    // transferVersion?: number;
  };
}

export interface RenderFileElement {
  type: 'file';
  data: BaseRenderData & {
    fileName: string;
    filePath: string;
    fileSize: number;
    // imgWidth: number;
    // imgHeight: number;
    fileToken: string;
    /** Hex md5（旧 wire 私聊文件 fileMd5 / codec md5Bytes2）。 */
    md5Bytes2?: string;
    /** Hex contentHash。 */
    contentHash?: string;
    /** 私聊文件下载（OIDB 0xE37_1200）需要的 45504 传输 blob。 */
    transferFlag45504?: string;
    uploadTime?: number;
    /** 群文件 busId（0x6D6_2 下载需要，默认 102）。 */
    busId?: number;
    /** QQ 随文件记录保存的传输错误文案。 */
    transferErrorText?: string;
    // picTransferState?: number;
    // transferVersion?: number;
    // transferState?: number;
    // videoToken: string;
  };
}

export interface RenderVideoElement {
  type: 'video';
  data: BaseRenderData & {
    fileName: string;
    fileSize: number;
    // imgWidth: number;
    // imgHeight: number;
    isOriginal: boolean;
    /** CDN download token for the original video (mp4). */
    fileToken: string;
    /** Upload/processing time (unix seconds). */
    uploadTime: number;
    /** Upload timestamp (unix seconds). */
    uploadTimestamp: number;
    /** File TTL in seconds; CDN expiry ≈ uploadTimestamp + fileTTL. */
    fileTTL: number;
    summary: string[];
    videoDuration: number;
    videoWidth: number;
    videoHeight: number;
    coverFileName: string;
    /** CDN download token for the video cover image. */
    videoToken: string;
    /** Absolute CDN expiry (unix seconds) when present (authoritative for video). */
    expireTimestamp: number;
    /** Valid period in seconds from upload, when present. */
    validPeriodSec: number;
    /** Hex md5（视频本体）。 */
    md5Bytes?: string;
    /** Hex sha1（视频本体 contentHash）。 */
    contentHash?: string;
    /** Hex channelParams（OIDB videoExt，取自封面缩略图 md5）。 */
    channelParams?: string;
    /** Hex videoFlag45421（OIDB videoExt，取自封面缩略图 contentHash）。 */
    videoFlag45421?: string;
    videoFlag45863?: number;
    /** StoreId（老 wire 解码带出；codec 元素的 fileFlag45415 不是 storeId）。 */
    storeId?: number;
    fileFlag45415?: number;
    // secondExpireTimestamp: number;
  };
}

export interface RenderPttElement {
  type: 'ptt';
  data: BaseRenderData & {
    fileName: string;
    filePath: string;
    fileSize: number;
    isOriginal: boolean;
    // md5: string;
    /** CDN download token for the voice clip (silk). */
    fileToken: string;
    /** Upload/processing time (unix seconds). */
    uploadTime: number;
    /** Upload timestamp (unix seconds). */
    uploadTimestamp: number;
    /** File TTL in seconds; CDN expiry ≈ uploadTimestamp + fileTTL. */
    fileTTL: number;
    summary: string[];
    /** Clip duration in seconds (wire tag 45906) — the render source of truth
     * for the 时长 label and bubble width; the waveform is decorative. */
    pttDuration: number;
    voiceChanged: boolean;
    /** AI 声聊 marker (wire tag 45915) — true only for AI-voice-chat clips. */
    isAiVoice?: boolean;
    /** Amplitude envelope; decorative only. AI 声聊 clips carry a fixed 30-byte
     * strip, so length/10 is NOT a reliable duration — use pttDuration. */
    waveform: number[];
    /** 语音转文字结果（wire tag 45923）— QQ 自己转的，或 WeQ 转完写回的。 */
    pttTranscript?: string;
    /** Hex md5（语音本体；OIDB ptt 下载的 fileHash，也是在线转写请求的 md5）。 */
    md5Bytes?: string;
    /** 32 位小写 hex md5 的字符串形态（wire tag 45424）。 */
    md5?: string;
    /** 语音编码格式（wire tag 45907；实测恒为 1）—— 在线转写请求的 `format`。 */
    pttFlag45907?: number;
    /** 群语音数值 file id（wire tag 45903）—— 在线转写请求的 `fileId`（群语音）。 */
    pttFlag45903?: number;
    /** 事件类型（wire tag 45922）—— 在线转写请求的 `eventType`（实测 0）。 */
    pttFlag45922?: number;
    /** Hex sha1（语音本体 contentHash）。 */
    contentHash?: string;
    /** StoreId（老 wire 解码带出；OIDB ptt 下载按此归桶）。 */
    storeId?: number;
    // transferState?: number;
    // picTransferState?: number;
    // transferVersion?: number;
  };
}

export interface RenderFaceElement {
  type: 'face';
  data: BaseRenderData & {
    faceId: number;
    faceText: string;
    /** Wire tag 45004 — local cache path (renamed from `faceExtDesc`). */
    localPath?: string;
    superEmojiCategory?: string;
    AniStickerId?: string;
    superEmojiFlag1?: number;
    superEmojiFlag2?: number;
    innerId?: string;
    surpriseId?: Uint8Array;
    superEmojiFlag3?: number;
    superEmojiFlag4?: number;
    canChain?: boolean;
    /**
     * 戳一戳互动表情的连击次数（本机库 tag 47617）—— subType=5 的戳一戳用它决定
     * 显示尺寸，见前端 `lib/pokeFace.ts`。
     */
    interactiveFaceCombo?: number;
  };
}

export interface RenderReplyElement {
  type: 'reply';
  data: BaseRenderData & {
    /** 导出时的缓存来源摘要，不将 origMsgId 误当成缓存消息的原生 ID。 */
    exportQuoteCache?: Record<string, string | number | null>;
    origSenderUid: string;
    origSenderNick?: string;
    // origReceiverUid: string;
    origMsgSeq: number;
    origSenderUin: number;
    origMsgTime: number;
    // origReceiverUin: number;
    origMsgId: bigint;
    origMsgIndex: number;
    /** The quoted message's elements, already mapped to render view ({type,data}). */
    origElements: RenderElement[];
    replyOrigMsgIdRef?: bigint;
    replyTextSummary?: string;
    authoredPreview?: true;
  };
}

export interface RenderGrayTipRevokeElement {
  type: 'grayTipRevoke';
  data: BaseRenderData & {
    recallSenderUid: string;
    recallRevokeUid: string;
    recallSenderNick: string;
    recallDisplayText: string;
    recallRevokeNick: string;
    recallElements?: GrayTipRevokeElement['recallElements'];
    recallDraftElements?: (
      | RenderTextElement
      | RenderAtElement
      | RenderPicElement
      | RenderFaceElement
    )[];
  };
}

export interface RenderGrayTipPokeElement {
  type: 'grayTipPoke';
  data: BaseRenderData & {
    actionId: number;
    detailedId: number;
    typeFlag: number;
    grayTipXmlContent: string;
    businessId: number;
    actionUniqueId: number;
    tipJson: string;
    tipType: number;
    actionInitiator?: { uid?: string; nickname?: string };
    actionTarget?: { uid?: string; nickname?: string };
    actionAttributes?: Array<{ key?: string; value?: string }>;
    grayTipReserved?: string;
  };
}

export interface RenderGrayTipGroupElement {
  type: 'grayTipGroup';
  data: BaseRenderData & {
    groupTipType: number;
    user1Uid?: string;
    user1Nick?: string;
    user1GroupNick?: string;
    user2Uid?: string;
    user2Nick?: string;
    user2GroupNick?: string;
    muteInfo?: {
      operator?: { uid?: string };
      mutedUser?: { uid?: string; groupNick?: string };
      timestamp?: bigint;
      duration?: number;
    };
    /** 提示所指的群名称（改群名 / 跨群邀请时才有）。 */
    groupTipGroupName?: string;
  };
}

export interface RenderGrayTipXmlElement {
  type: 'grayTipXml';
  data: BaseRenderData &
    Pick<
      GrayTipXmlElement,
      | 'detailId'
      | 'grayTipXmlContent'
      | 'tipJson'
      | 'actionInitiator'
      | 'actionTarget'
      | 'actionAttributes'
    >;
}

export interface RenderArkElement {
  type: 'ark';
  data: BaseRenderData & {
    arkData: string;
  };
}

export interface RenderMfaceElement {
  type: 'mface';
  data: BaseRenderData & {
    emojiPackId: number;
    encryptKey: string;
    mfaceType: number;
    mfaceSubType: boolean;
    /** Lowercase hex of the market emoticon id — the on-disk marketface file name. */
    marketEmoticonIdHex: string;
    mediaType: number;
    // renderFlag: boolean;
    previewWidth: number;
    previewHeight: number;
    isAnimated: boolean;
  };
}

export interface RenderMarkdownElement {
  type: 'markdown';
  data: BaseRenderData & {
    markdownContent: string;
    markdownMeta: MarkdownElement['markdownMeta'];
    // markdownFlag48703: any;
    markdownTextSummary: string;
    /**
     * QQ 闪传 (flash-transfer) info (proto tag 48708). Present only on flash
     * transfer cards; when set, the renderer draws the markdown as a flash
     * transfer file card instead of plain markdown. Shape: { fileSetId,
     * thumbnailName, fileBytes, thumbAlt, createTime }.
     */
    flashTransferInfo?: MarkdownElement['flashTransferInfo'];
  };
}

/**
 * One message inside a merged-forward (合并转发), lifted from the 40900 cache.
 * The exporters attach a list of these to a multiMsg element's render data so
 * TXT / CSV / JSON / HTML / ChatLab can render the real forwarded content
 * instead of a bare `[合并转发]` placeholder. `elements` are already render-view
 * mapped; a nested forward re-appears as a `multiMsg` element inside `elements`,
 * carrying its own `forwardMessages` (recursion is resolved at expand time).
 */
export interface ForwardMessage {
  msgId?: string;
  recordIdentity?: string;
  senderUid?: string;
  /** Sender display name (nickname / card / uin fallback). */
  senderName: string;
  /** Sender QQ number, when known ('' otherwise). */
  senderUin: string;
  /** Send time, unix seconds (0 when absent). */
  sendTime: number;
  /** Render-view elements of this forwarded message. */
  elements: RenderElement[];
}

/** 机器人内联键盘的一个按钮。 */
export interface RenderKeyboardButton {
  buttonId?: string;
  /** 按钮文案。 */
  label: string;
  /** 点击目标：链接（actionType=2）或指令文本。 */
  action: string;
  /** 动作类型。2 = 打开链接，其余暂未观测。 */
  actionType: number;
}

export interface RenderInlineKeyboardElement {
  type: 'inlineKeyboard';
  data: BaseRenderData & {
    /** 按钮，按行分组。 */
    rows: RenderKeyboardButton[][];
    /** 机器人 appid（不是 uin）。 */
    botAppId: string;
  };
}

export interface RenderMultiMsgElement {
  type: 'multiMsg';
  data: BaseRenderData & {
    resId: string;
    xmlContent: string;
    sessionId: string;
    /**
     * Real forwarded messages, expanded from the 40900 cache by the export
     * pipeline. Absent on the live-chat render path (the front-end fetches the
     * forward lazily via `getForwardMessages`); present only when an exporter
     * pre-expanded it so the output can inline the content.
     */
    forwardMessages?: ForwardMessage[];
  };
}

export interface RenderCallElement {
  type: 'call';
  data: BaseRenderData & {
    answerType: number;
    duration: number;
    callMethod: number;
    callSummary: string[];
  };
}

export interface RenderWalletElement {
  type: 'wallet';
  data: BaseRenderData & {
    walletTargetUin?: number;
    walletDetail?: WalletElement['walletDetail'];
    walletOrderId?: string;
    walletRedbagType?: number;
    walletDesignatedUin?: number;
    walletExt?: WalletElement['walletExt'];
  };
}

export interface RenderOnlineFileElement {
  type: 'onlineFile';
  data: BaseRenderData & {
    fileName: string;
    filePath: string;
    fileSize: number;
    imgWidth: number;
    imgHeight: number;
    fileToken: string;
  };
}

export interface RenderOnlineFolderElement {
  type: 'onlineFolder';
  data: BaseRenderData & {
    fileName: string;
    filePath: string;
    fileSize: number;
    fileToken: string;
  };
}

export interface RenderEmojiBounceElement {
  type: 'emojiBounce';
  data: BaseRenderData & {
    emojiBounceId: number;
    emojiBounceName: string;
    emojiBounceDetail: {
      flag52142?: number;
      name?: string;
      textSummary?: string;
    };
    emojiBounceTextSummary: string;
    emojiBouncePcText: string;
  };
}

export interface RenderQqDynamicElement {
  type: 'qqDynamic';
  data: BaseRenderData & {
    dynamicType: number;
    dynamicId: string;
    dynamicDesc: {
      mainDesc?: string;
      subDesc?: string;
    };
    dynamicDesc2: {
      mainDesc?: string;
      subDesc?: string;
    };
    dynamicCoverUrl: string;
    dynamicZoneLogoUrl: string;
    /** 实测可重复出现两次（如密友绑定场景，双方各自的 uin）。 */
    dynamicPublisherUin: number[];
    dynamicPublisherUid?: string;
    dynamicMeta: string;
    dynamicTags?: Array<{
      flag48191?: boolean;
      tagId?: number;
      tagContent?: string;
    }>;
  };
}

export interface RenderShareLocationElement {
  type: 'shareLocation';
  data: BaseRenderData & {
    shareLocationText: string;
  };
}

/**
 * 文件传输完成灰条 (GRAY_TIP subType=10). Structurally a FILE element in an
 * elementType=8 wrapper. Covers both a received file and a successful upload,
 * so it reads as the direction-neutral "文件传输完成".
 */
export interface RenderGrayTipFileRecvElement {
  type: 'grayTipFileRecv';
  data: BaseRenderData & {
    fileName: string;
    fileSize?: number;
    fileToken?: string;
  };
}

/**
 * 临时会话灰条 (GRAY_TIP subType=15). `tempSessionGroupCode` is the SOURCE
 * GROUP's code (verified against group_msg_table), not the peer's uin.
 */
export interface RenderGrayTipTempSessionElement {
  type: 'grayTipTempSession';
  data: BaseRenderData & {
    tempSessionGroupCode: string;
  };
}

export interface RenderUnknownElement {
  type: 'unknown';
  data: BaseRenderData & {
    elementType: number;
  };
}

export type RenderElement =
  | RenderTextElement
  | RenderAtElement
  | RenderPicElement
  | RenderFileElement
  | RenderVideoElement
  | RenderPttElement
  | RenderFaceElement
  | RenderReplyElement
  | RenderGrayTipRevokeElement
  | RenderGrayTipPokeElement
  | RenderGrayTipGroupElement
  | RenderGrayTipXmlElement
  | RenderArkElement
  | RenderMfaceElement
  | RenderMarkdownElement
  | RenderMultiMsgElement
  | RenderInlineKeyboardElement
  | RenderCallElement
  | RenderWalletElement
  | RenderOnlineFileElement
  | RenderOnlineFolderElement
  | RenderEmojiBounceElement
  | RenderQqDynamicElement
  | RenderShareLocationElement
  | RenderGrayTipFileRecvElement
  | RenderGrayTipTempSessionElement
  | RenderUnknownElement;

/** Lowercase hex of a byte array (empty string when absent). */
function toHex(bytes: Uint8Array | undefined): string {
  if (!bytes || bytes.length === 0) return '';
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

const observedElements = new WeakMap<Element[], RenderElement[] | null>();

/** Register rows read once by the shared message watcher. */
export function shareObservedElements(elements: Element[]): void {
  if (!observedElements.has(elements)) observedElements.set(elements, null);
}

export function toObservedRenderElements(elements: Element[]): RenderElement[] {
  const prior = observedElements.get(elements);
  if (prior) return prior;
  const result = toRenderElements(elements);
  if (prior === null) observedElements.set(elements, result);
  return result;
}

/** 协议引用子元素已经解码，直接递归投影，避免被当成 QQ 原库元素再次解码。 */
export function renderDecodedElements(elements: Record<string, unknown>[]): RenderElement[] {
  return elements.map((el) => {
    if (el.kind === 'reply') {
      const { kind: _kind, origElements, ...rest } = el;
      const data: Record<string, unknown> = { ...rest };
      if (Array.isArray(origElements)) {
        data.origElements = renderDecodedElements(origElements as Record<string, unknown>[]);
      }
      return { type: 'reply', data } as unknown as RenderElement;
    }
    return toRenderElements([el as Element])[0]!;
  });
}

export function toRenderElements(elements: Element[]): RenderElement[] {
  return elements.map((el) => {
    switch (el.kind) {
      case 'text':
        return mapText(el as TextElement);
      case 'at':
        return mapAt(el as AtElement);
      case 'pic':
        return mapPic(el as PicElement);
      case 'file':
        return mapFile(el as FileElement);
      case 'video':
        return mapVideo(el as VideoElement);
      case 'ptt':
        return mapPtt(el as PttElement);
      case 'face':
        return mapFace(el as FaceElement);
      case 'reply':
        return mapReply(el as ReplyElement);
      case 'grayTipRevoke':
        return mapGrayTipRevoke(el as GrayTipRevokeElement);
      case 'grayTipPoke':
        return mapGrayTipPoke(el as GrayTipPokeElement);
      case 'grayTipGroup':
        return mapGrayTipGroup(el as GrayTipGroupElement);
      case 'grayTipXml':
        return mapGrayTipXml(el as GrayTipXmlElement);
      case 'ark':
        return mapArk(el as ArkElement);
      case 'mface':
        return mapMface(el as MfaceElement);
      case 'markdown':
        return mapMarkdown(el as MarkdownElement);
      case 'multiMsg':
        return mapMultiMsg(el as MultiMsgElement);
      case 'inlineKeyboard':
        return mapInlineKeyboard(el as InlineKeyboardElement);
      case 'call':
        return mapCall(el as CallElement);
      case 'wallet':
        return mapWallet(el as WalletElement);
      case 'onlineFile':
        return mapOnlineFile(el as OnlineFileElement);
      case 'onlineFolder':
        return mapOnlineFolder(el as OnlineFolderElement);
      case 'emojiBounce':
        return mapEmojiBounce(el as EmojiBounceElement);
      case 'qqDynamic':
        return mapQqDynamic(el as QqDynamicElement);
      case 'shareLocation':
        return mapShareLocation(el as ShareLocationElement);
      case 'grayTipFileRecv':
        return mapGrayTipFileRecv(el as GrayTipFileRecvElement);
      case 'grayTipTempSession':
        return mapGrayTipTempSession(el as GrayTipTempSessionElement);
      case 'unknown':
        return mapUnknown(el as UnknownElement);
      default: {
        // Element 联合已被上面的 case 穷尽；真跑到这里说明 codec 新增了 kind
        // 而这里没跟上，原样透传避免整条消息渲染失败。
        const { kind, ...rest } = el as Extract<Element, { kind: string }>;
        return { type: kind, data: rest } as unknown as RenderElement;
      }
    }
  });
}

function mapText(el: TextElement): RenderTextElement {
  const urlVerify = decodeUrlVerify(el.urlVerifyFlag);
  return {
    type: 'text',
    data: {
      textContent: el.textContent,
      ...(urlVerify ? { urlVerify } : {}),
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapAt(el: AtElement): RenderAtElement {
  return {
    type: 'at',
    data: {
      textContent: el.textContent,
      atTargetUid: el.atTargetUid,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapPic(el: PicElement): RenderPicElement {
  return {
    type: 'pic',
    data: {
      fileName: el.fileName,
      fileSize: el.fileSize,
      imgWidth: el.imgWidth,
      imgHeight: el.imgHeight,
      imgType: el.imgType,
      isOriginal: el.isOriginal,
      // 45424 是**大写** hex，统一成小写，免得同一个 md5 出现两种写法、缓存键各算一份。
      md5: el.md5 ? el.md5.toLowerCase() : toHex(el.md5Bytes),
      fileToken: el.fileToken,
      uploadTime: el.uploadTime,
      uploadTimestamp: el.uploadTimestamp,
      fileTTL: el.fileTTL,
      ...(el.thumbnailUrl ? { thumbnailUrl: el.thumbnailUrl } : {}),
      // previewUrl: el.previewUrl,
      originalUrl: el.originalUrl,
      summary: el.summary,
      // cdnHost: el.cdnHost,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
      filePath: el.filePath,
      ...(el.localPath ? { localPath: el.localPath } : {}),
      ...(el.isFlash === true ? { isFlash: true } : {}),
      // picTransferState: el.picTransferState,
      // transferVersion: el.transferVersion,
    },
  };
}

function mapFile(el: FileElement): RenderFileElement {
  const transferErrorText = el.transferErrorText?.trim();
  return {
    type: 'file',
    data: {
      fileName: el.fileName,
      filePath: el.filePath,
      fileSize: el.fileSize,
      // imgWidth: el.imgWidth,
      // imgHeight: el.imgHeight,
      fileToken: el.fileToken,
      md5Bytes2: toHex(el.md5Bytes2),
      contentHash: toHex(el.contentHash),
      transferFlag45504: el.transferFlag45504,
      uploadTime: el.uploadTime,
      busId: el.busId,
      ...(transferErrorText ? { transferErrorText } : {}),
      // picTransferState: el.picTransferState,
      // transferVersion: el.transferVersion,
      // transferState: el.transferState,
      // videoToken: el.videoToken,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapVideo(el: VideoElement): RenderVideoElement {
  return {
    type: 'video',
    data: {
      fileName: el.fileName,
      fileSize: el.fileSize,
      // imgWidth: el.imgWidth,
      // imgHeight: el.imgHeight,
      isOriginal: el.isOriginal,
      fileToken: el.fileToken,
      uploadTime: el.uploadTime,
      uploadTimestamp: el.uploadTimestamp,
      fileTTL: el.fileTTL,
      summary: el.summary,
      videoDuration: el.videoDuration,
      videoWidth: el.videoWidth,
      videoHeight: el.videoHeight,
      coverFileName: el.coverFileName,
      videoToken: el.videoToken,
      expireTimestamp: el.expireTimestamp,
      validPeriodSec: el.validPeriodSec,
      md5Bytes: toHex(el.md5Bytes),
      contentHash: toHex(el.contentHash),
      channelParams: toHex(el.channelParams),
      videoFlag45421: toHex(el.videoFlag45421),
      videoFlag45863: el.videoFlag45863,
      storeId: el.storeId,
      fileFlag45415: el.fileFlag45415,
      // secondExpireTimestamp: el.secondExpireTimestamp,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapPtt(el: PttElement): RenderPttElement {
  return {
    type: 'ptt',
    data: {
      fileName: el.fileName,
      filePath: el.filePath,
      fileSize: el.fileSize,
      isOriginal: el.isOriginal,
      // md5: el.md5,
      fileToken: el.fileToken,
      uploadTime: el.uploadTime,
      uploadTimestamp: el.uploadTimestamp,
      fileTTL: el.fileTTL,
      summary: el.summary,
      pttDuration: el.pttDuration,
      voiceChanged: el.voiceChanged,
      isAiVoice: el.isAiVoice,
      waveform: Array.from(el.waveform ?? []),
      pttTranscript: el.pttTranscript,
      md5Bytes: toHex(el.md5Bytes),
      md5: el.md5,
      pttFlag45907: el.pttFlag45907,
      pttFlag45903: el.pttFlag45903,
      pttFlag45922: el.pttFlag45922,
      contentHash: toHex(el.contentHash),
      storeId: el.storeId,
      // transferState: el.transferState,
      // picTransferState: el.picTransferState,
      // transferVersion: el.transferVersion,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapFace(el: FaceElement): RenderFaceElement {
  return {
    type: 'face',
    data: {
      faceId: el.faceId,
      faceText: el.faceText,
      localPath: el.localPath,
      superEmojiCategory: el.superEmojiCategory,
      AniStickerId: el.AniStickerId,
      // superEmojiFlag1: el.superEmojiFlag1,
      // superEmojiFlag2: el.superEmojiFlag2,
      innerId: el.innerId,
      surpriseId: el.surpriseId,
      // superEmojiFlag3: el.superEmojiFlag3,
      // superEmojiFlag4: el.superEmojiFlag4,
      canChain: el.canChain,
      interactiveFaceCombo: el.interactiveFaceCombo,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

/** 本地重写的快照没有原消息元素 ID，摘要与这段文字一致（也允许清空正文）。 */
export function hasAuthoredReplyPreview(el: ReplyElement): boolean {
  const [preview] = el.origElements ?? [];
  return (
    el.origElements?.length === 1 &&
    preview?.elementType === ElementType.TEXT &&
    preview.elementId === undefined &&
    typeof el.replyTextSummary === 'string' &&
    preview.textContent === el.replyTextSummary
  );
}

function mapReply(el: ReplyElement): RenderReplyElement {
  const replyTextSummary = el.replyTextSummary?.trim();
  return {
    type: 'reply',
    data: {
      origSenderUid: el.origSenderUid,
      ...(el.replyOrigSenderNick ? { origSenderNick: el.replyOrigSenderNick } : {}),
      // origReceiverUid: el.origReceiverUid,
      origMsgSeq: el.origMsgSeq,
      origSenderUin: el.origSenderUin,
      origMsgTime: el.origMsgTime,
      // origReceiverUin: el.origReceiverUin,
      origMsgId: el.origMsgId,
      origMsgIndex: el.origMsgIndex,
      // origElements arrive as raw ElementWire (no kind/type); decode then map
      // to the same render view ({type,data}) the main elements use so the
      // front-end reply quote can render them with the shared element renderer.
      origElements: toRenderElements((el.origElements ?? []).map((w) => decodeElement(w as never))),
      // replyOrigMsgIdRef: el.replyOrigMsgIdRef,
      ...(replyTextSummary ? { replyTextSummary } : {}),
      ...(hasAuthoredReplyPreview(el) ? { authoredPreview: true } : {}),
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function recallDraftElements(elements: GrayTipRevokeElement['recallElements']) {
  if (!elements?.length) return undefined;
  const draft: NonNullable<RenderGrayTipRevokeElement['data']['recallDraftElements']> = [];
  for (const raw of elements) {
    if (!raw || typeof raw !== 'object') return undefined;
    // 元素 ID 属于旧消息，不随重新编辑带进新草稿。
    const element = decodeElement({ ...raw, elementId: undefined } as never);
    if (element.kind === 'text' && element.textContent) draft.push(mapText(element));
    else if (element.kind === 'at' && element.atTargetUid && element.textContent)
      draft.push(mapAt(element));
    else if (element.kind === 'face' && Number.isInteger(element.faceId))
      draft.push(mapFace(element));
    else if (
      element.kind === 'pic' &&
      (element.filePath ||
        element.fileName ||
        element.fileToken ||
        element.originalUrl ||
        element.md5 ||
        element.md5Bytes?.length)
    )
      draft.push(mapPic(element));
    else return undefined; // 不能跳过无法恢复的元素，避免回填一份缺内容的草稿。
  }
  return draft;
}

function mapGrayTipRevoke(el: GrayTipRevokeElement): RenderGrayTipRevokeElement {
  const draft = recallDraftElements(el.recallElements);
  return {
    type: 'grayTipRevoke',
    data: {
      recallSenderUid: el.recallSenderUid,
      recallRevokeUid: el.recallRevokeUid,
      recallSenderNick: el.recallSenderNick,
      recallDisplayText: el.recallDisplayText,
      recallRevokeNick: el.recallRevokeNick,
      recallElements: el.recallElements,
      ...(draft ? { recallDraftElements: draft } : {}),
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapGrayTipPoke(el: GrayTipPokeElement): RenderGrayTipPokeElement {
  return {
    type: 'grayTipPoke',
    data: {
      actionId: el.actionId,
      detailedId: el.detailedId,
      typeFlag: el.typeFlag,
      grayTipXmlContent: el.grayTipXmlContent,
      businessId: el.businessId,
      actionUniqueId: el.actionUniqueId,
      tipJson: el.tipJson,
      tipType: el.tipType,
      actionInitiator: el.actionInitiator,
      actionTarget: el.actionTarget,
      actionAttributes: el.actionAttributes,
      grayTipReserved: el.grayTipReserved,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapGrayTipGroup(el: GrayTipGroupElement): RenderGrayTipGroupElement {
  return {
    type: 'grayTipGroup',
    data: {
      groupTipType: el.groupTipType,
      user1Uid: el.user1Uid,
      user1Nick: el.user1Nick,
      user1GroupNick: el.user1GroupNick,
      user2Uid: el.user2Uid,
      user2Nick: el.user2Nick,
      user2GroupNick: el.user2GroupNick,
      muteInfo: el.muteInfo,
      groupTipGroupName: el.groupTipGroupName,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapGrayTipXml(el: GrayTipXmlElement): RenderGrayTipXmlElement {
  return {
    type: 'grayTipXml',
    data: {
      detailId: el.detailId,
      grayTipXmlContent: el.grayTipXmlContent,
      tipJson: el.tipJson,
      actionInitiator: el.actionInitiator,
      actionTarget: el.actionTarget,
      actionAttributes: el.actionAttributes,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapArk(el: ArkElement): RenderArkElement {
  return {
    type: 'ark',
    data: {
      arkData: el.arkData,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapMface(el: MfaceElement): RenderMfaceElement {
  return {
    type: 'mface',
    data: {
      emojiPackId: el.emojiPackId,
      encryptKey: el.encryptKey,
      mfaceType: el.mfaceType,
      mfaceSubType: el.mfaceSubType,
      marketEmoticonIdHex: toHex(el.marketEmoticonId),
      mediaType: el.mediaType,
      // renderFlag: el.renderFlag,
      previewWidth: el.previewWidth,
      previewHeight: el.previewHeight,
      isAnimated: el.isAnimated,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapMarkdown(el: MarkdownElement): RenderMarkdownElement {
  return {
    type: 'markdown',
    data: {
      markdownContent: el.markdownContent,
      markdownMeta: el.markdownMeta,
      // markdownFlag48703: el.markdownFlag48703,
      markdownTextSummary: el.markdownTextSummary,
      flashTransferInfo: el.flashTransferInfo,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapMultiMsg(el: MultiMsgElement): RenderMultiMsgElement {
  return {
    type: 'multiMsg',
    data: {
      resId: el.resId,
      xmlContent: el.xmlContent,
      sessionId: el.sessionId,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapInlineKeyboard(el: InlineKeyboardElement): RenderInlineKeyboardElement {
  return {
    type: 'inlineKeyboard',
    data: {
      rows: (el.keyboardRows ?? [])
        .map((row) =>
          (row.buttons ?? [])
            .filter((b) => b.label)
            .map((b) => ({
              buttonId: b.buttonId,
              label: b.label ?? '',
              action: b.action ?? '',
              actionType: b.actionType ?? 0,
            })),
        )
        .filter((row) => row.length > 0),
      botAppId: el.keyboardBotAppId?.toString() ?? '',
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapCall(el: CallElement): RenderCallElement {
  return {
    type: 'call',
    data: {
      answerType: el.answerType,
      duration: el.duration,
      callMethod: el.callMethod,
      callSummary: el.callSummary,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapWallet(el: WalletElement): RenderWalletElement {
  return {
    type: 'wallet',
    data: {
      walletTargetUin: el.walletTargetUin,
      walletDetail: el.walletDetail,
      walletOrderId: el.walletOrderId,
      walletRedbagType: el.walletRedbagType,
      walletDesignatedUin: el.walletDesignatedUin,
      walletExt: el.walletExt,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapOnlineFile(el: OnlineFileElement): RenderOnlineFileElement {
  return {
    type: 'onlineFile',
    data: {
      fileName: el.fileName,
      filePath: el.filePath,
      fileSize: el.fileSize,
      imgWidth: el.imgWidth,
      imgHeight: el.imgHeight,
      fileToken: el.fileToken,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapOnlineFolder(el: OnlineFolderElement): RenderOnlineFolderElement {
  return {
    type: 'onlineFolder',
    data: {
      fileName: el.fileName,
      filePath: el.filePath,
      fileSize: el.fileSize,
      fileToken: el.fileToken,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapEmojiBounce(el: EmojiBounceElement): RenderEmojiBounceElement {
  return {
    type: 'emojiBounce',
    data: {
      emojiBounceId: el.emojiBounceId,
      emojiBounceName: el.emojiBounceName,
      emojiBounceDetail: el.emojiBounceDetail,
      emojiBounceTextSummary: el.emojiBounceTextSummary,
      emojiBouncePcText: el.emojiBouncePcText,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapQqDynamic(el: QqDynamicElement): RenderQqDynamicElement {
  return {
    type: 'qqDynamic',
    data: {
      dynamicType: el.dynamicType,
      dynamicId: el.dynamicId,
      dynamicDesc: el.dynamicDesc,
      dynamicDesc2: el.dynamicDesc2,
      dynamicCoverUrl: el.dynamicCoverUrl,
      dynamicZoneLogoUrl: el.dynamicZoneLogoUrl,
      dynamicPublisherUin: el.dynamicPublisherUin,
      dynamicPublisherUid: el.dynamicPublisherUid,
      dynamicMeta: el.dynamicMeta,
      dynamicTags: el.dynamicTags,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapShareLocation(el: ShareLocationElement): RenderShareLocationElement {
  return {
    type: 'shareLocation',
    data: {
      shareLocationText: el.shareLocationText,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapGrayTipFileRecv(el: GrayTipFileRecvElement): RenderGrayTipFileRecvElement {
  return {
    type: 'grayTipFileRecv',
    data: {
      fileName: el.fileName,
      fileSize: el.fileSize,
      fileToken: el.fileToken,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapGrayTipTempSession(el: GrayTipTempSessionElement): RenderGrayTipTempSessionElement {
  return {
    type: 'grayTipTempSession',
    data: {
      tempSessionGroupCode: el.tempSessionGroupCode,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}

function mapUnknown(el: UnknownElement): RenderUnknownElement {
  return {
    type: 'unknown',
    data: {
      elementType: el.elementType,
      elementId: el.elementId,
      isSender: el.isSender,
      subType: el.subType,
    },
  };
}
