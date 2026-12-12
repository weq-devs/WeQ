// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { AccountServices } from '../src/main/context/app_context';
import { sampleHomeChatLines } from '../src/main/home_chat_lines';

/** 构造一套最小可用的服务假身：一个私聊会话、一条对方发来的纯文本消息。 */
function servicesWith(text: string): AccountServices {
  return {
    profile: { getSelfProfile: async () => ({ uin: 10000n }) },
    recentContacts: {
      getRecentContact: async () => [
        {
          chatType: 1, // KCHATTYPEC2C → direct
          targetUid: 'u-peer',
          targetUin: 20000n,
          senderNick: '对方',
          targetRemark: '',
          targetDisplayName: '',
        },
      ],
    },
    msgs: {
      getC2cLatest: async () => [
        { senderUin: 20000n, elements: [{ type: 'text', data: { textContent: text } }] },
      ],
    },
  } as unknown as AccountServices;
}

describe('首页聊天短句采样缓存', () => {
  it('同一 QQ 号切换数据源（换服务实例）后不串用上一数据源的私聊短句', async () => {
    const sourceA = servicesWith('来自数据源甲的句子');
    const sourceB = servicesWith('来自数据源乙的句子');

    const first = await sampleHomeChatLines(sourceA, 5);
    expect(first.map((line) => line.text)).toEqual(['来自数据源甲的句子']);

    // 同实例、TTL 内：命中缓存（不再重新采样，内容一致）。
    const cached = await sampleHomeChatLines(sourceA, 5);
    expect(cached.map((line) => line.text)).toEqual(['来自数据源甲的句子']);

    // 换服务实例（同号不同 configId）：必须返回新源内容，而不是缓存里的旧源文本。
    const switched = await sampleHomeChatLines(sourceB, 5);
    expect(switched.map((line) => line.text)).toEqual(['来自数据源乙的句子']);
  });

  it('排除自己发的、带媒体的与超长短句', async () => {
    const svc = {
      profile: { getSelfProfile: async () => ({ uin: 10000n }) },
      recentContacts: {
        getRecentContact: async () => [
          { chatType: 1, targetUid: 'u-peer', targetUin: 20000n, senderNick: '对方' },
        ],
      },
      msgs: {
        getC2cLatest: async () => [
          {
            senderUin: 10000n,
            elements: [{ type: 'text', data: { textContent: '自己发的不要' } }],
          },
          { senderUin: 20000n, elements: [{ type: 'image', data: {} }] },
          { senderUin: 20000n, elements: [{ type: 'text', data: { textContent: '短' } }] },
          {
            senderUin: 20000n,
            elements: [{ type: 'text', data: { textContent: 'https://example.com/链接不要' } }],
          },
          {
            senderUin: 20000n,
            elements: [{ type: 'text', data: { textContent: '合格的短句留下来' } }],
          },
        ],
      },
    } as unknown as AccountServices;
    const lines = await sampleHomeChatLines(svc, 10);
    expect(lines.map((line) => line.text)).toEqual(['合格的短句留下来']);
    expect(lines[0]).toMatchObject({ uin: '20000', name: '对方' });
  });
});
