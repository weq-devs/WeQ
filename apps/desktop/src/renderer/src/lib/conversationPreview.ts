/**
 * 会话列表「最新消息」预览：把 `recent_contact_v3_table` 的 40051 预览元素解析
 * 成可渲染节点（文本 + 表情）。
 *
 * QQ 把整条消息冗余存进了预览列 —— 灰条的 gtip XML / tipJson、群提示的结构化
 * 字段、表情消息的 textContent + faceId 全都在里面，与消息表 40800 的内容一字
 * 不差。所以预览是纯本地计算，不需要回查消息表、不产生任何异步请求。
 *
 * 此前只读 `displayText` 单个字段，于是丢了两类信息：表情消息只显示 "/斜眼笑"
 * 而丢掉正文 "看出来了"；灰条根本没有 displayText，退化成按 kind 直译的死标签
 * ——subType=12 在 codec 里叫 grayTipXml（XML 类灰条的统称），于是「回应了你的
 * 消息」被显示成了别的东西。
 */

import { DOMParser, type Node } from '@xmldom/xmldom';
import { TipGroupElementType } from '@weq/codec';
import { giftArkSummary, parseArkData, resolveGiftArk } from '@weq/service/ark-cards';
import { flashPreviewLabel } from './flashShare';
import { grayTipJsonPersonParam } from './grayTipProfile';
import { SELF_LABEL } from './selfIdentity';

export type PreviewNode =
  | { t: 'text'; text: string }
  /** `label` 缺失时由渲染层查 emoji.db 补全（gtip XML 的 <face> 只带 id）。 */
  | { t: 'face'; faceId: number; label?: string };

/** 无有效文本的媒体类元素的固定括号标签。 */
const KIND_LABEL: Record<string, string> = {
  pic: '[图片]',
  file: '[文件]',
  video: '[视频]',
  ptt: '[语音]',
  face: '[表情]',
  mface: '[贴纸]',
  ark: '[卡片消息]',
  markdown: '[卡片消息]',
  multiMsg: '[合并转发]',
  call: '[通话]',
  wallet: '[红包]',
  onlineFile: '[在线文件]',
  onlineFolder: '[在线文件夹]',
  emojiBounce: '[表情互动]',
  qqDynamic: '[QQ动态]',
  reply: '[回复]',
  shareLocation: '[位置共享]',
  grayTipTempSession: '[临时会话]',
};

type Rec = Record<string, unknown>;
type DisplayNames = Pick<ReadonlyMap<string, string>, 'get'>;

/** 没有「自己」身份上下文时的占位集合（如公会私信列表）。 */
const NO_SELF: ReadonlySet<string> = new Set();

/** 正文和本地发送占位共用元素归一化，沿用列表的表情、灰条与媒体解析。 */
export function messageElementsPreview(elements: readonly unknown[]): Rec {
  const previewElements = elements.flatMap((raw) => {
    if (!raw || typeof raw !== 'object') return [];
    const element = raw as { type?: string; text?: string; data?: Rec };
    return [
      {
        ...element.data,
        kind: element.type === 'at' ? 'text' : element.type,
        textContent: element.data?.textContent ?? element.text,
        displayText: element.data?.faceText,
        markdownContent49099: element.data?.markdownContent,
      },
    ];
  });
  return { ...previewElements[0], previewElements };
}

export function previewNodes(
  preview: unknown,
  selfIdentities: ReadonlySet<string> = NO_SELF,
  displayNames: DisplayNames = new Map(),
): PreviewNode[] {
  if (!preview || typeof preview !== 'object') return [];
  const el = preview as Rec;
  if (Array.isArray(el.previewElements)) {
    const elements = el.previewElements.filter((item): item is Rec =>
      Boolean(item && typeof item === 'object' && !Array.isArray(item)),
    );
    // Markdown 的兼容 TEXT 元素是同一份正文，不重复显示。
    const hasText = elements.some(
      (item) => item.kind === 'text' && hasVisibleText(str(item.textContent)),
    );
    return elements
      .filter((item) => !(hasText && item.kind === 'markdown'))
      .flatMap((item) => {
        const { previewElements: _nested, ...single } = item;
        if (single.kind === 'text' && typeof single.textContent === 'string')
          return [{ t: 'text' as const, text: flashPreviewLabel(single.textContent) }];
        return previewNodes(single, selfIdentities, displayNames);
      });
  }
  const kind = str(el.kind);
  if (kind === 'pic' && num(el.subType) === 1) return [{ t: 'text', text: '[表情]' }];
  if (kind === 'ark' && el.arkData) {
    const gift = resolveGiftArk(parseArkData(el.arkData));
    if (gift) return [{ t: 'text', text: giftArkSummary(gift) }];
  }

  // 表情消息：QQ 把正文塞进 textContent、表情单独放 faceId，displayText 只有
  // 表情名。两部分都要，顺序与消息体一致（正文在前、表情在后）。
  if (kind === 'face') {
    const nodes: PreviewNode[] = [];
    const body = str(el.textContent).trim();
    if (body) nodes.push({ t: 'text', text: body });
    const faceId = num(el.faceId);
    if (el.faceId !== undefined && Number.isInteger(faceId) && faceId >= 0)
      nodes.push({ t: 'face', faceId, label: str(el.displayText) || undefined });
    return nodes.length ? nodes : [{ t: 'text', text: '[表情]' }];
  }

  // 灰条优先读自带的 payload —— 它比 displayText 完整，且灰条常常根本没有
  // displayText（全库 400 条会话里 grayTipGroup/Poke/Xml 无一例外）。
  if (kind.startsWith('grayTip')) {
    const nodes = grayTipNodes(el, kind, selfIdentities, displayNames);
    if (nodes?.length) return nodes;
  }

  // 纯文本元素：displayText 为空时用正文兜底。QQ 的机器人 markdown 消息在 40051
  // 里存成 [markdown, text] 两个元素，TEXT 元素带 textContent 但 49093 是空的。
  if (kind === 'text') {
    const text = str(el.textContent).trim();
    if (hasVisibleText(text)) return [{ t: 'text', text: flashPreviewLabel(text) }];
  }

  // 机器人 markdown：49093 只有 "[Markdown]" 标签，正文在 49099（次选 48705 摘
  // 要 / 45101 正文），列表里应该显示正文而不是标签。
  if (kind === 'markdown') {
    const content =
      str(el.markdownContent49099).trim() ||
      str(el.markdownTextSummary).trim() ||
      str(el.textContent).trim();
    if (hasVisibleText(content)) return [{ t: 'text', text: content }];
  }

  const display = str(el.displayText).trim();
  if (hasVisibleText(display)) return [{ t: 'text', text: flashPreviewLabel(display) }];

  const label = KIND_LABEL[kind];
  return label ? [{ t: 'text', text: label }] : [];
}

/** 预览节点拍平成纯文本（搜索 / @我 检测 / 无障碍标签用）。 */
export function previewNodesToText(nodes: PreviewNode[]): string {
  return nodes
    .map((n) => (n.t === 'text' ? n.text : n.label || `[表情${n.faceId}]`))
    .join('')
    .trim();
}

// ---------- 灰条 ----------------------------------------------------------

function grayTipNodes(
  el: Rec,
  kind: string,
  self: ReadonlySet<string>,
  displayNames: DisplayNames,
): PreviewNode[] | null {
  if (kind === 'grayTipRevoke') {
    const senderUid = str(el.recallSenderUid).trim();
    const revokerUid = str(el.recallRevokeUid).trim();
    const name = (uid: string, role: 'Sender' | 'Revoke') =>
      (self.has(uid) ? SELF_LABEL : '') ||
      displayNames.get(uid) ||
      str(el[`recall${role}GroupNick`]).trim() ||
      str(el[`recall${role}Nick`]).trim() ||
      str(el[`recall${role}NickCopy`]).trim();
    const sender = name(senderUid, 'Sender');
    const revoker = name(revokerUid, 'Revoke');
    // 昵称相同不代表同一人；管理员撤回不使用个人撤回后缀。
    if (senderUid && revokerUid && senderUid !== revokerUid) {
      return [
        { t: 'text', text: `${revoker || '某成员'} 撤回了一条 ${sender || '某成员'} 的消息` },
      ];
    }
    // QQ 的精简 40051 可只带原发送者；同一 UID 的双方昵称也可能只填一侧。
    const actor =
      (senderUid && senderUid === revokerUid
        ? sender || revoker
        : revokerUid || revoker
          ? revoker
          : sender) || '某成员';
    const suffix = str(el.recallDisplayText).trim() || str(el.displayText).trim();
    // 47713 通常只有自定义后缀，兼容旧记录中已带撤回动作的文案。
    const text = suffix.includes('撤回了一条')
      ? suffix.startsWith('撤回了一条')
        ? `${actor} ${suffix}`
        : suffix
      : `${actor} 撤回了一条消息${suffix ? ` ${suffix}` : ''}`;
    return [{ t: 'text', text }];
  }

  if (kind === 'grayTipFileRecv') {
    const name = str(el.fileName).trim();
    return [{ t: 'text', text: name ? `[文件传输完成] ${name}` : '[文件传输完成]' }];
  }

  if (kind === 'grayTipGroup') {
    return [{ t: 'text', text: groupTipText(el, self, displayNames) ?? '[群提示]' }];
  }

  // 戳一戳 / XML 类灰条（表情回应、入群邀请、…）：两种等价编码，XML 更常见。
  const names = nameByUid(el, self, displayNames);
  const xml = str(el.grayTipXmlContent);
  if (xml) {
    const nodes = parseGtipXml(xml, names);
    if (nodes.length) return nodes;
  }
  const tipJson = str(el.tipJson);
  if (tipJson) {
    const nodes = parseTipJson(tipJson, names);
    if (nodes.length) return nodes;
  }
  return null;
}

/**
 * 群提示（入群 / 群名修改 / 禁言 / 解散）。文案与聊天区 `elementText` 保持一致，
 * 字段来自 40051 自带的 groupTipType / user1Nick / user2Nick / muteInfo。
 */
export function groupTipText(
  el: Rec,
  self: ReadonlySet<string> = NO_SELF,
  displayNames: DisplayNames = new Map(),
): string | null {
  const user1 = str(el.user1GroupNick) || str(el.user1Nick);
  const user2 = str(el.user2GroupNick) || str(el.user2Nick);
  const mute = el.muteInfo as Rec | undefined;

  if (mute && typeof mute === 'object') {
    const duration = num(mute.duration);
    const target = mute.mutedUser as Rec | undefined;
    const targetUid = str(target?.uid).trim() || str(el.user2Uid).trim();
    const targetNick = str(target?.groupNick).trim() || user2;
    // 个人禁言可能只带 UID；不能把昵称缺失当成全员禁言。
    if (targetUid || targetNick) {
      const name = self.has(targetUid)
        ? SELF_LABEL
        : displayNames.get(targetUid) || targetNick || '某成员';
      return duration > 0 ? `${name} 被禁言` : `${name} 被解除禁言`;
    }
    return duration > 0 ? '开启了全员禁言' : '关闭了全员禁言';
  }

  switch (num(el.groupTipType)) {
    case TipGroupElementType.KMEMBERADD: {
      const memberUid = str(el.user1Uid).trim();
      const operatorUid = str(el.user2Uid).trim();
      const member = user1 || displayNames.get(memberUid) || memberUid;
      if (!member) return null;
      const operator = user2 || displayNames.get(operatorUid) || operatorUid;
      return operatorUid && operatorUid !== memberUid
        ? `${member} 加入了群聊（${operator} 审核通过）`
        : `${member} 加入了群聊`;
    }
    case TipGroupElementType.KDISBANDED:
      return '该群已被群主解散';
    case TipGroupElementType.KQUITTE:
      return user1 ? `${user1} 将你移出了群聊` : null;
    case TipGroupElementType.KGROUPNAMEMODIFIED: {
      const name = str(el.groupTipGroupName).trim();
      return `${user1 ? `${user1} ` : ''}${name ? `修改群名为 ${name}` : '修改了群名'}`;
    }
    default:
      return user1 ? `${user1} 更新了群信息` : null;
  }
}

/**
 * gtip XML → 节点。`<qq>` 是人名、`<nor>`/`<url>` 是文字、`<face>` 是表情。
 * 节点上的 `nm` 属性经常是空的，此时依次退到元素自带的 actionInitiator/Target
 * 昵称、actionAttributes 里按出场序排列的 `uin_str{N}`，最后才是裸 uid ——
 * 全程读元素内部字段，不发请求。
 */
function parseGtipXml(xml: string, names: NameLookup): PreviewNode[] {
  let gtip: Node | undefined;
  try {
    const doc = new DOMParser().parseFromString(xml, 'text/xml');
    gtip = doc.getElementsByTagName('gtip')[0];
  } catch {
    return [];
  }
  if (!gtip) return [];

  const nodes: PreviewNode[] = [];
  let personIndex = 0;
  for (const node of Array.from(gtip.childNodes)) {
    switch (node.nodeName) {
      case 'qq': {
        const uid = attr(node, 'uin');
        // `jp` 是该节点的 QQ 号（入群邀请类灰条会填），比裸 uid 可读。
        const label = attr(node, 'nm');
        const name = names.resolve(uid, personIndex++, attr(node, 'jp'), label);
        if (name) pushText(nodes, name);
        break;
      }
      case 'nor':
      case 'url':
        pushText(nodes, attr(node, 'txt') || nodeText(node));
        break;
      case 'face': {
        const faceId = Number(attr(node, 'id'));
        if (Number.isFinite(faceId) && faceId > 0) nodes.push({ t: 'face', faceId });
        break;
      }
      default:
        break;
    }
  }
  return nodes;
}

interface TipJsonItem {
  type?: string;
  txt?: string;
  uid?: string;
  uin?: string;
  nm?: string;
  jp?: string;
  param?: string[];
}

/** tipJson → 节点。与 gtip XML 等价的 JSON 编码，字段名一一对应。 */
function parseTipJson(raw: string, names: NameLookup): PreviewNode[] {
  let items: TipJsonItem[];
  try {
    items = (JSON.parse(raw) as { items?: TipJsonItem[] }).items ?? [];
  } catch {
    return [];
  }
  if (!Array.isArray(items)) return [];

  const nodes: PreviewNode[] = [];
  let personIndex = 0;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'qq' || item.type === 'url') {
      const param = grayTipJsonPersonParam(item);
      const uid = str(item.uid) || str(item.uin) || param;
      if (item.type === 'url' && !uid) {
        pushText(nodes, str(item.nm) || str(item.txt));
        continue;
      }
      const label =
        str(item.nm) || (item.type === 'url' && /^\d+$/.test(param) ? str(item.txt) : '');
      const name = names.resolve(uid, personIndex++, str(item.uin), label) || str(item.txt);
      if (name) pushText(nodes, name);
    } else {
      pushText(nodes, item.txt ?? '');
    }
  }
  return nodes;
}

/**
 * 灰条里人名的本地解析器。先认「自己」（uid 命中调用方给的身份集合就写「你」）；
 * 否则按 uid 命中元素自带的 actionInitiator/Target 昵称；再命中不了就按此人在灰
 * 条里的出场序取 actionAttributes 的 `uin_str{N}`（QQ 把参与者的 uin 按同样的顺
 * 序平铺在这里），至少给出一个 QQ 号而不是一串 base64 uid。
 */
interface NameLookup {
  resolve(uid: string, personIndex: number, uinHint?: string, label?: string): string;
}

function nameByUid(el: Rec, self: ReadonlySet<string>, displayNames: DisplayNames): NameLookup {
  const byUid = new Map<string, string>();
  for (const key of ['actionInitiator', 'actionTarget']) {
    const who = el[key] as Rec | undefined;
    if (!who || typeof who !== 'object') continue;
    const uid = str(who.uid);
    const nick = str(who.nickname);
    if (uid && nick) byUid.set(uid, nick);
  }

  const attrs = Array.isArray(el.actionAttributes) ? (el.actionAttributes as Rec[]) : [];
  const attrValue = (key: string): string => {
    const hit = attrs.find((a) => a && str(a.key) === key);
    return hit ? str(hit.value).trim() : '';
  };

  return {
    resolve(uid, personIndex, uinHint, label) {
      if (self.has(uid)) return SELF_LABEL;
      if (label && label !== uid && !/^\d+$/.test(label)) return label;
      const known = byUid.get(uid);
      const uin = attrValue(`uin_str${personIndex + 1}`) || uinHint || label || uid;
      if (known && known !== uid && known !== uin) return known;
      if (self.has(uin)) return SELF_LABEL;
      const resolved = displayNames.get(uid) || displayNames.get(uin);
      if (resolved) return resolved;
      // nick_str1/uin_str1/… 与 <qq> 节点的出场序一一对应（1-based）。
      return (
        attrValue(`nick_str${personIndex + 1}`) ||
        attrValue(`uin_str${personIndex + 1}`) ||
        (uinHint ?? '') ||
        uid
      );
    },
  };
}

/** 收集预览发送者及灰条引用的身份，交由现有资料与群名片解析器补全。 */
export function previewIdentityIds(preview: unknown, senderUid = ''): string[] {
  const ids = new Set<string>();
  if (senderUid) ids.add(senderUid);
  if (!preview || typeof preview !== 'object') return [...ids];
  const el = preview as Rec;
  if (Array.isArray(el.previewElements)) {
    for (const item of el.previewElements) {
      for (const id of previewIdentityIds(item)) ids.add(id);
    }
    return [...ids];
  }
  if (!str(el.kind).startsWith('grayTip')) return [...ids];
  if (el.kind === 'grayTipGroup') {
    const mute = el.muteInfo as Rec | undefined;
    for (const value of [
      el.user1Uid,
      el.user2Uid,
      (mute?.operator as Rec | undefined)?.uid,
      (mute?.mutedUser as Rec | undefined)?.uid,
    ]) {
      const uid = str(value).trim();
      if (uid) ids.add(uid);
    }
  }
  for (const key of ['recallSenderUid', 'recallRevokeUid']) {
    const uid = str(el[key]);
    if (uid) ids.add(uid);
  }
  for (const key of ['actionInitiator', 'actionTarget']) {
    const who = el[key] as Rec | undefined;
    if (who && str(who.uid)) ids.add(str(who.uid));
  }
  try {
    if (str(el.grayTipXmlContent)) {
      const doc = new DOMParser().parseFromString(str(el.grayTipXmlContent), 'text/xml');
      for (const node of Array.from(doc.getElementsByTagName('qq'))) {
        for (const key of ['uin', 'uid', 'jp']) {
          const value = attr(node, key);
          if (value.startsWith('u_') || /^\d+$/.test(value)) ids.add(value);
        }
      }
    }
    if (str(el.tipJson)) {
      const items = (JSON.parse(str(el.tipJson)) as { items?: TipJsonItem[] }).items;
      if (Array.isArray(items))
        for (const item of items) {
          if (!item || typeof item !== 'object') continue;
          if (item.type !== 'qq' && item.type !== 'url') continue;
          for (const value of [str(item.uid), str(item.uin), grayTipJsonPersonParam(item)]) {
            if (value.startsWith('u_') || /^\d+$/.test(value)) ids.add(value);
          }
        }
    }
  } catch {
    /* Malformed preview still uses its existing text fallback. */
  }
  return [...ids];
}

// ---------- 工具 ----------------------------------------------------------

/** 相邻文本合并成一个节点，省得渲染层输出一串碎 span。 */
function pushText(nodes: PreviewNode[], text: string): void {
  if (!text) return;
  const last = nodes[nodes.length - 1];
  if (last?.t === 'text') last.text += text;
  else nodes.push({ t: 'text', text });
}

/**
 * 是否含至少一个可见字符。QQ 对纯表情消息会在 displayText 里塞不可见的 sysface
 * 控制符，直接渲染就是一行空白。
 */
function hasVisibleText(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 0x20 && c !== 0x7f && !(c >= 0x80 && c <= 0x9f)) return true;
  }
  return false;
}

function attr(node: Node, name: string): string {
  const attrs = (
    node as Node & {
      attributes?: { getNamedItem(n: string): { nodeValue?: string | null } | null };
    }
  ).attributes;
  return attrs?.getNamedItem(name)?.nodeValue || '';
}

/** `<nor>正文</nor>` 这种把文字写在元素内容里的写法,属性里没有 `txt`。 */
function nodeText(node: Node): string {
  return (typeof node.textContent === 'string' ? node.textContent : '').trim();
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function num(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string' && v !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}
