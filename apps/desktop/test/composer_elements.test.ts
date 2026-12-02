import { describe, expect, it } from 'vitest';
import {
  composerQuoteElement,
  composerQuoteToken,
  quoteFromMessage,
} from '../src/renderer/src/im-template/template/composerQuote.shared';
import {
  buildOptimisticRender,
  buildComposerSendPlan,
} from '../src/renderer/src/im-template/template/composerSend';
import {
  elementToToken,
  elementsToComposerText,
} from '../src/renderer/src/im-template/template/draftElements';
import type { Message } from '../src/renderer/src/im-template/template/types';
import {
  favEmojiItem,
  parseMessageParts,
} from '../src/renderer/src/im-template/template/emojiPacks';
import { FaceSubType } from '@weq/codec';
import {
  repeatSendPlan,
  repeatTarget,
  canRepeatMessage,
  forwardUnsupportedReason,
  type RepeatElement,
} from '../src/renderer/src/lib/messageRepeat';
import {
  mentionClipboardHtml,
  readMentionClipboard,
} from '../src/renderer/src/lib/mentionClipboard';
import { resolveMentionLabels, resolveSendMentions } from '../src/renderer/src/lib/mentionIdentity';
import { filterMentionMembers } from '../src/renderer/src/im-template/template/mentions';
import { createTemplateDemoData } from './support/templateDemoData';
import { atAllMentionState } from '../src/renderer/src/lib/atAllMention';
import { prepareReeditDraft } from '../src/renderer/src/im-template/template/composerReedit';
import { buildSendElems, type SendElement } from '@weqbot/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { QqMessageContent } from '../src/renderer/src/components/QqMessageContent';

describe('引用消息重新编辑', () => {
  const message = { body: '摘要', createdAt: '2026-10-18T12:00:00Z' } as Message;

  it('媒体引用复用摘要规则，不尝试把被引用图片当正文重新上传，嵌套引用不重复发送', async () => {
    const prepared = await prepareReeditDraft(
      message,
      [
        {
          type: 'reply',
          data: {
            origMsgSeq: 7,
            origElements: [
              { type: 'reply', data: { origMsgSeq: 3 } },
              { type: 'pic', data: { fileName: 'unavailable.png' } },
            ],
          },
        },
        { type: 'text', data: { textContent: '正文' } },
      ],
      new AbortController().signal,
    );
    expect(prepared.locals).toEqual([]);
    const plan = buildComposerSendPlan({ ...prepared, superStickers: new Map() });
    expect(plan).toEqual({
      kind: 'elements',
      elements: [
        { kind: 'reply', origMsgSeq: 7, origElements: [{ kind: 'text', textContent: '[图片]' }] },
        { kind: 'text', textContent: '正文' },
      ],
    });
    if (plan.kind !== 'elements') throw new Error('应按混排消息发送');
    expect(() => buildSendElems(plan.elements as SendElement[])).not.toThrow();
  });

  it('已保存的发送草稿不按历史摘要再次转换，引用指针和已有内容保持不变', async () => {
    const elements = [
      {
        kind: 'reply',
        origMsgSeq: 7,
        origMsgIndex: 120,
        origElements: [{ kind: 'text', textContent: '原摘要' }],
      },
      { kind: 'text', textContent: '正文' },
    ];
    const body = elementsToComposerText(elements);
    const prepared = await prepareReeditDraft(
      { ...message, composerDraft: { body, locals: [] } },
      [],
      new AbortController().signal,
    );
    expect(prepared.body).toBe(body);
    const plan = buildComposerSendPlan({ ...prepared, superStickers: new Map() });
    expect(plan).toEqual({ kind: 'elements', elements });
    if (plan.kind !== 'elements') throw new Error('应按混排消息发送');
    expect(() => buildSendElems(plan.elements as SendElement[])).not.toThrow();
  });
});

describe('composer_quote', () => {
  describe('发送引用的内容与编号', () => {
    it.each(['本地好友备注', '本地群名片'])(
      '未同步的引用气泡显示 %s，发送计划不携带本地名称',
      async (senderName) => {
        const quote = quoteFromMessage({
          msgSeq: '120',
          clientSeq: '7',
          body: '原消息正文',
          sender: { identityValue: '20002', displayName: senderName },
          createdAt: '2026-10-18T00:00:00+08:00',
        } as Message)!;
        const body = composerQuoteToken(quote);
        const render = buildOptimisticRender({ body, locals: [], superStickers: new Map() });
        const html = renderToStaticMarkup(
          createElement(QqMessageContent, { elements: render.elements, sendTimeMs: 0 }),
        );
        expect(html).toContain(senderName);
        const restored = await prepareReeditDraft(
          { body: '[引用]', createdAt: '', composerDraft: { body } },
          [],
          new AbortController().signal,
        );
        expect(restored.body).toBe(body);
        expect(buildOptimisticRender({ ...restored, superStickers: new Map() }).elements).toEqual(
          render.elements,
        );
        const plan = buildComposerSendPlan({ body, locals: [], superStickers: new Map() });
        expect(plan.kind).toBe('elements');
        if (plan.kind !== 'elements') throw new Error('应按混排消息发送');
        expect(plan.elements[0]).not.toHaveProperty('origSenderDisplayName');
        expect(buildSendElems(plan.elements as SendElement[])).toEqual(
          buildSendElems([
            {
              kind: 'reply',
              origMsgSeq: 7,
              origMsgIndex: 120,
              origSenderUin: 20002,
              origMsgTime: quote.msgTime,
              origElements: [{ kind: 'text', textContent: '原消息正文' }],
            },
          ]),
        );
      },
    );
    it('粘贴引用保留本地名称和原指针，旧草稿没有名称时仍以 QQ 号兜底', () => {
      const originalElement = {
        kind: 'reply',
        origMsgSeq: 7,
        origMsgIndex: 120,
        origSenderUin: 20002,
        origElements: [{ kind: 'text', textContent: '原摘要' }],
      };
      const quote = {
        msgSeq: 120,
        senderName: '本地备注',
        preview: '原摘要',
        originalElement,
      };
      const render = buildOptimisticRender({
        body: composerQuoteToken(quote),
        locals: [],
        superStickers: new Map(),
      });
      expect(render.elements[0]?.data).toMatchObject({
        origMsgSeq: 7,
        origMsgIndex: 120,
        origSenderDisplayName: '本地备注',
      });
      expect(originalElement).not.toHaveProperty('origSenderDisplayName');
      expect(
        buildComposerSendPlan({
          body: composerQuoteToken(quote),
          locals: [],
          superStickers: new Map(),
        }),
      ).toEqual({ kind: 'elements', elements: [originalElement] });
      const legacy = buildOptimisticRender({
        body: elementToToken(originalElement),
        locals: [],
        superStickers: new Map(),
      });
      expect(
        renderToStaticMarkup(
          createElement(QqMessageContent, { elements: legacy.elements, sendTimeMs: 0 }),
        ),
      ).toContain('20002');
    });
    it('引用摘要里的提及保留文字，不要求重新解析 UIN 或发送通知', () => {
      const quote = quoteFromMessage({
        msgSeq: '120',
        body: '@测试成员',
        qqElements: [{ type: 'at', data: { atTargetUid: 'u_peer', textContent: '@测试成员' } }],
      } as unknown as Message)!;
      expect(composerQuoteElement(quote).origElements).toEqual([
        { kind: 'text', textContent: '@测试成员' },
      ]);
    });
    it('保留摘要，乐观消息使用会话序号跳转，wire 使用私聊 client sequence', () => {
      const quote = quoteFromMessage({
        msgSeq: '120',
        clientSeq: '7',
        body: '原消息正文',
        sender: { identityValue: '20002', displayName: '测试用户' },
        createdAt: '2026-10-18T00:00:00+08:00',
        qqElements: [{ type: 'text', data: { textContent: '原消息正文' } }],
      } as unknown as Message)!;
      const element = composerQuoteElement(quote);
      expect(element).toMatchObject({
        origMsgSeq: 7,
        origMsgIndex: 120,
        origElements: [{ kind: 'text', textContent: '原消息正文' }],
      });
      const render = buildOptimisticRender({
        body: elementToToken(element),
        locals: [],
        superStickers: new Map(),
      });
      expect(render.elements[0]).toMatchObject({
        type: 'reply',
        data: {
          origMsgIndex: 120,
          origClientSeq: 7,
          origElements: [{ type: 'text', data: { textContent: '原消息正文' } }],
        },
      });
    });
  });
});

describe('favorite_emoji_composer', () => {
  describe('收藏表情草稿发送', () => {
    const item = favEmojiItem('personal', '', 'thumb', 'aabbccddeeff.png', '收藏');
    it('兼容已有草稿 token，混排只提交逻辑资源，不把预览地址当成本机文件', () => {
      const plan = buildComposerSendPlan({
        body: `前${item.token}后`,
        locals: [],
        superStickers: new Map(),
      });
      expect(plan).toEqual({
        kind: 'elements',
        elements: [
          { kind: 'text', textContent: '前' },
          {
            kind: 'image',
            source: {
              kind: 'favoriteEmoji',
              scope: 'personal',
              bucket: '',
              variant: 'thumb',
              file: 'aabbccddeeff.png',
            },
          },
          { kind: 'text', textContent: '后' },
        ],
      });
      expect(parseMessageParts(item.token)[0]).toMatchObject({
        type: 'emoji',
        item: { kind: 'fav' },
      });
    });
    it('乐观占位沿用 cemoji 图片预览而非文件名文本', () => {
      const render = buildOptimisticRender({
        body: item.token,
        locals: [],
        superStickers: new Map(),
      });
      expect(render.elements).toEqual([
        { type: 'pic', data: { localPreviewUrl: item.src, subType: 1, summary: '[表情]' } },
      ]);
      expect(render.body).toBe('[表情]');
    });
  });
});

describe('message_repeat', () => {
  const plain = (value: string): RepeatElement => ({ type: 'text', data: { textContent: value } });

  const mention = (uid: string, label: string): RepeatElement => ({
    type: 'at',
    data: { atTargetUid: uid, textContent: label },
  });

  const message = (id: string, elements: RepeatElement[]) => ({ id, qqElements: elements });

  describe('逐条转发预检', () => {
    it.each(['grayTipPoke', 'grayTipRecall', 'wallet', 'call', 'unknown', 'future-element'])(
      '%s 不等价重发，混排时整条忽略而不是只发文字',
      (type) => {
        expect(forwardUnsupportedReason([{ type }])).toContain(type);
        expect(forwardUnsupportedReason([plain('不能只发这部分'), { type }])).toContain(type);
      },
    );
    it('图片与超级表情的运行时准备不误判为不可发送，来源引用不会阻止正文', () => {
      for (const elements of [
        [plain('正文')],
        [{ type: 'pic', data: {} }],
        [{ type: 'face', data: { faceId: 358, subType: FaceSubType.SUPER_EMOJI } }],
        [{ type: 'reply', data: { origElements: [{ type: 'grayTipPoke' }] } }, plain('正文')],
        [{ type: 'file', data: { localPath: '/synthetic/file.txt' } }],
      ])
        expect(forwardUnsupportedReason(elements)).toBeNull();
      expect(forwardUnsupportedReason([])).toContain('没有可重发');
      expect(forwardUnsupportedReason([plain('')])).toContain('没有可重发');
      expect(forwardUnsupportedReason([{ type: 'reply' }])).toContain('没有可重发');
      expect(
        forwardUnsupportedReason([
          { type: 'file', data: { localPath: '/synthetic/file.txt' } },
          plain('正文'),
        ]),
      ).toContain('混合');
    });
  });

  describe('单条消息 +1 可用性', () => {
    it('不要求连续重复或位于最新窗口，支持文本、提及、表情与图片', () => {
      for (const element of [
        plain('历史消息'),
        mention('u_fixture', '@昵称'),
        { type: 'face', data: { faceId: 14 } },
        { type: 'pic', data: { md5: 'a'.repeat(32) } },
      ]) {
        expect(canRepeatMessage(message('history', [element]))).toBe(true);
      }
    });
    it.each(['grayTip', 'grayTipPoke', 'grayTipRecall', 'wallet', 'call', 'unknown'])(
      '%s 即使混有文字也不能重发',
      (type) => {
        expect(canRepeatMessage(message('system', [{ type }]))).toBe(false);
        expect(canRepeatMessage(message('mixed', [plain('正文'), { type }]))).toBe(false);
      },
    );
    it('空内容、缺少原始元素及乐观发送状态不提供入口，撤回删除仍按正文判断', () => {
      const normal = message('fixture', [plain('正文')]);
      for (const item of [
        { id: 'preview', body: '只有预览' },
        message('empty', []),
        message('empty-text', [plain('')]),
        { ...normal, optimistic: 'sending' },
        { ...normal, optimistic: 'failed' },
        { ...normal, optimistic: 'sent' },
        { ...normal, optimisticRejected: true },
      ])
        expect(canRepeatMessage(item)).toBe(false);
      // 手动 +1 只按内容判断：撤回 / 删除不再阻止入口，改由自动提示的候选判定兜住。
      expect(canRepeatMessage({ ...normal, recall: {} })).toBe(true);
      expect(canRepeatMessage({ ...normal, deletedKind: 'qq' })).toBe(true);
      expect(repeatTarget([normal, { ...normal, recall: {} }], true)).toBeNull();
      expect(repeatTarget([normal, { ...normal, deletedKind: 'qq' }], true)).toBeNull();
    });
  });

  describe('最新连续消息 +1', () => {
    it('略过灰条、失败、撤回和删除，不越过不同正文或不可重发的正常消息', () => {
      const first = message('a', [plain('相同')]);
      const last = message('b', [plain('相同')]);
      const tip = message('tip', [{ type: 'grayTipPoke' }]);
      const different = message('different', [plain('不同')]);
      expect(repeatTarget([first, last], true)).toBe(last);
      expect(repeatTarget([first, tip, last], false)).toBeNull();
      for (const ignored of [
        tip,
        { ...different, optimistic: 'failed' },
        { ...different, optimistic: 'sent', optimisticRejected: true },
        { ...different, recall: {} },
        { ...different, deletedKind: 'qq' },
      ]) {
        expect(repeatTarget([first, ignored, last], true)).toBe(last);
        expect(repeatTarget([first, last, ignored], true)).toBe(last);
        expect(repeatTarget([ignored, last], true)).toBeNull();
      }
      for (const blocker of [
        different,
        message('wallet', [{ type: 'wallet' }]),
        { ...different, optimistic: 'sending' },
      ]) {
        expect(repeatTarget([first, blocker, tip, last], true)).toBeNull();
      }
    });
    it('比较实际元素而不是预览标签，文本切段和缓存元信息不影响同一内容', () => {
      expect(
        repeatTarget([message('a', [plain('ab')]), message('b', [plain('a'), plain('b')])], true)
          ?.id,
      ).toBe('b');
      const pic = (md5: string, token: string) => ({
        type: 'pic',
        data: { md5, fileToken: token, elementId: token },
      });
      expect(
        repeatTarget([message('a', [pic('aa', 'a')]), message('b', [pic('AA', 'b')])], true)?.id,
      ).toBe('b');
      expect(
        repeatTarget([message('a', [pic('aa', 'a')]), message('b', [pic('bb', 'b')])], true),
      ).toBeNull();
      expect(
        repeatTarget(
          [message('a', [mention('u_a', '@甲')]), message('b', [mention('u_b', '@甲')])],
          true,
        ),
      ).toBeNull();
      expect(
        repeatTarget(
          [
            message('a', [mention('u_a', '@对方备注')]),
            message('b', [mention('u_a', '@我的备注')]),
          ],
          true,
        )?.id,
      ).toBe('b');
    });
    it('商城贴纸保留贴纸 GUID、包和密钥，普通/超级/随机表情保留对应协议形态', () => {
      expect(
        repeatSendPlan(
          [{ type: 'face', data: { faceId: 324, subType: FaceSubType.QQ_BUILTIN_NEW } }],
          new Map(),
          false,
        ),
      ).toMatchObject({
        kind: 'elements',
        elements: [{ kind: 'face', faceId: 324, smallFace: true }],
      });
      const plan = repeatSendPlan(
        [
          {
            type: 'mface',
            data: {
              marketEmoticonIdHex: 'a'.repeat(32),
              emojiPackId: 23,
              encryptKey: 'fixture',
              faceName: '贴纸',
            },
          },
        ],
        new Map(),
        true,
      );
      expect(plan).toMatchObject({
        kind: 'elements',
        elements: [
          {
            kind: 'mface',
            marketEmoticonId: 'a'.repeat(32),
            emojiPackId: 23,
            encryptKey: 'fixture',
          },
        ],
      });
      expect(
        repeatSendPlan(
          [{ type: 'face', data: { faceId: 324, subType: FaceSubType.QQ_BUILTIN_OLD } }],
          new Map(),
          false,
        ),
      ).toMatchObject({
        kind: 'elements',
        elements: [{ kind: 'face', faceId: 324, smallFace: true }],
      });
      expect(
        repeatSendPlan(
          [{ type: 'face', data: { faceId: 358, subType: FaceSubType.SUPER_EMOJI, innerId: '4' } }],
          new Map([['358', { packId: '1', stickerId: '2' }]]),
          true,
        ),
      ).toMatchObject({
        kind: 'elements',
        elements: [{ superSticker: { packId: '1', stickerId: '2', resultId: '4' } }],
      });
      expect(() =>
        repeatSendPlan(
          [{ type: 'face', data: { faceId: 358, subType: FaceSubType.SUPER_EMOJI } }],
          new Map(),
          true,
        ),
      ).toThrow('超级表情目录');
    });
    it('图片复用已有指纹上传，不依赖复制文字或把媒体降为占位', () => {
      const plan = repeatSendPlan(
        [
          {
            type: 'pic',
            data: {
              md5: 'a'.repeat(32),
              contentHash: 'b'.repeat(40),
              fileSize: 123,
              imgWidth: 40,
              imgHeight: 50,
              subType: 1,
            },
          },
        ],
        new Map(),
        false,
      );
      expect(plan).toMatchObject({
        kind: 'elements',
        elements: [
          {
            kind: 'image',
            subType: 1,
            fingerprint: { md5Hex: 'a'.repeat(32), sha1Hex: 'b'.repeat(40), fileSize: 123 },
          },
        ],
      });
      expect(() => repeatSendPlan([{ type: 'pic', data: {} }], new Map(), true)).toThrow(
        '不能等价重发',
      );
      expect(() => repeatSendPlan([{ type: 'wallet', data: {} }], new Map(), true)).toThrow();
    });
  });

  describe('以唯一身份复制和重发提及', () => {
    it('HTML 剪贴板 → 昵称 → 输入框 token → 发出真 @，同名不同人不混淆', () => {
      const source = [
        plain('你好 '),
        mention('u_one', '@别人给他的备注'),
        plain(' 和 '),
        mention('u_two', '@同名'),
      ];
      const copied = mentionClipboardHtml(source)!;
      const parsed = readMentionClipboard(copied.html)!;
      const resolved = resolveMentionLabels(parsed, [
        { uid: 'u_one', nick: '公开昵称' },
        { uid: 'u_two', nick: '另一位成员' },
      ]);
      const body = elementsToComposerText(
        resolved.map((element) => ({ kind: element.type, ...element.data })),
      );
      const plan = buildComposerSendPlan({ body, locals: [], superStickers: new Map() });
      expect(plan).toMatchObject({
        kind: 'elements',
        elements: [
          { kind: 'text', textContent: '你好 ' },
          { kind: 'at', atTargetUid: 'u_one', textContent: '@公开昵称' },
          { kind: 'text', textContent: ' 和 ' },
          { kind: 'at', atTargetUid: 'u_two', textContent: '@另一位成员' },
        ],
      });
      expect(repeatSendPlan(resolved, new Map(), true)).toMatchObject(plan);
    });
    it('全体成员与未知成员保留目标；不沿用来源备注，也不按名字猜 UID', () => {
      const resolved = resolveMentionLabels(
        [mention('all', '@everyone'), mention('u_missing', '@熟悉的名字')],
        [{ uid: 'u_other', nick: '熟悉的名字' }],
      );
      expect(resolved[0]?.data?.textContent).toBe('@全体成员');
      expect(resolved[1]?.data?.textContent).toBe('@u_missing');
      expect(repeatSendPlan(resolved, new Map(), false)).toMatchObject({
        kind: 'elements',
        elements: [{ all: true, atTargetUid: 'all' }, { atTargetUid: 'u_missing' }],
      });
      expect(readMentionClipboard('<span>@只有文字</span>')).toBeNull();
      expect(
        resolveMentionLabels(
          [mention('u_one', '@旧名 '), plain('正文')],
          [{ uid: 'u_one', nick: '新名' }],
        )[0]?.data?.textContent,
      ).toBe('@新名 ');
    });
    it('旧草稿及引用中的提及按昵称重解，缺少昵称只使用号码且不改变目标', () => {
      const people = [
        { uid: 'u_one', uin: '12345', nick: '  公开昵称  ', remark: '私密备注' },
        { uid: 'u_two', uin: '23456', nick: '', remark: '另一条备注' },
      ];
      const source = [
        mention('u_one', '@私密备注 '),
        {
          type: 'reply',
          data: { origMsgSeq: 42, origElements: [mention('u_two', '@另一条备注')] },
        },
        { type: 'at', data: { atTargetUin: 12345, textContent: '@旧备注' } },
      ];
      const resolved = resolveMentionLabels(source, people);
      expect(resolved[0]?.data).toEqual({ atTargetUid: 'u_one', textContent: '@公开昵称 ' });
      expect(resolved[1]?.data).toEqual({
        origMsgSeq: 42,
        origElements: [mention('u_two', '@23456')],
      });
      expect(resolved[2]?.data).toEqual({
        atTargetUin: 12345,
        atTargetUid: 'u_one',
        textContent: '@公开昵称',
      });
      expect(source[0]?.data?.textContent).toBe('@私密备注 ');
    });
    it('发送计划中的旧提及和嵌套引用使用昵称，媒体字节和引用编号保持原样', async () => {
      const image = { kind: 'image', source: new Uint8Array([1, 2, 3]) };
      const oldMention = { kind: 'at', atTargetUid: 'u_one', textContent: '@私密备注 ' };
      const elements = [
        image,
        oldMention,
        { kind: 'reply', origMsgSeq: 42, origElements: [oldMention, image] },
      ];
      const resolved = await resolveSendMentions(elements, async (pending) =>
        resolveMentionLabels(pending, [{ uid: 'u_one', nick: '公开昵称' }]),
      );
      const expectedMention = { ...oldMention, textContent: '@公开昵称 ' };
      expect(resolved).toEqual([
        image,
        expectedMention,
        { kind: 'reply', origMsgSeq: 42, origElements: [expectedMention, image] },
      ]);
      expect(resolved[0]).toBe(image);
      expect(oldMention.textContent).toBe('@私密备注 ');
    });
    it('粘贴只恢复安全身份和文字，不执行 HTML、不加载资源', () => {
      const parsed = readMentionClipboard(
        '<script>alert(1)</script><img src="https://invalid.example/secret"><span data-weq-at-uid="u_one" onclick="alert(1)">@旧名字</span>\n正文',
      )!;
      expect(parsed).toEqual([mention('u_one', '@旧名字'), plain('\n正文')]);
    });
    it('成员列表不截成固定八人，普通成员和管理员始终展示全体成员候选', () => {
      const demo = createTemplateDemoData();
      const conversation = {
        id: 'fixture',
        type: 'group',
        members: Array.from({ length: 20 }, (_, index) => ({
          ...demo.user,
          id: `u_${index}`,
          identityValue: String(index),
          role: index === 0 ? 'owner' : 'member',
        })),
      };
      for (const currentUserId of ['u_0', 'u_1']) {
        const candidates = filterMentionMembers(conversation, '', currentUserId);
        expect(candidates.length).toBe(20);
        expect(candidates[0]?.id).toBe('all');
      }
    });
    it.each([
      {
        role: 'member',
        canManage: false,
        canAtAll: true,
        personal: 2,
        group: 4,
        selectable: false,
      },
      { role: 'admin', canManage: true, canAtAll: true, personal: 2, group: 4, selectable: true },
      { role: 'admin', canManage: true, canAtAll: false, personal: 2, group: 4, selectable: false },
      { role: 'admin', canManage: true, canAtAll: true, personal: 0, group: 4, selectable: false },
      { role: 'admin', canManage: true, canAtAll: true, personal: 2, group: 0, selectable: false },
    ])('全体成员可用性单独核实权限与额度：$role / $personal / $group', (fixture) => {
      expect(
        atAllMentionState({
          online: true,
          data: {
            role: fixture.role,
            canManage: fixture.canManage,
            quota: {
              canAtAll: fixture.canAtAll,
              remainCountForUin: fixture.personal,
              remainCountForGroup: fixture.group,
            },
          },
        }).selectable,
      ).toBe(fixture.selectable);
    });
  });
});
