// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';
import type { RenderElement } from '@weq/service';

const recentContacts = vi.hoisted(() =>
  [
    { chatType: 'KCHATTYPEGROUP', targetUid: '456', targetUin: 0n },
    { chatType: 'KCHATTYPETEMPC2CFROMGROUP', targetUid: 'u_peer', targetUin: 123n },
    { chatType: 'KCHATTYPEGROUPHELPER', targetUid: 'helper', targetUin: 0n },
    { chatType: 'KCHATTYPEC2C', targetUid: '', targetUin: 999n },
  ].map((row) => ({
    msgSeq: 1n,
    sendTime: 1792461600n,
    topTime: 0n,
    tempSourceGroupCode: 0n,
    ...row,
  })),
);
const profileRead = vi.hoisted(() => vi.fn(async () => null));
beforeEach(() => profileRead.mockClear());
const cacheRead = vi.hoisted(() => vi.fn(async () => null));
const legacyBefore = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => []));
const localMessagePage = vi.hoisted(() => {
  const message = {
    msgId: 9007199254740993n,
    msgSeq: 2n,
    sendTime: 1792461600n,
    senderUid: 'fixture_sender',
    senderUin: 1n,
    elements: [],
  };
  return vi.fn(async (..._args: unknown[]) => [message]);
});
const profileCache = vi.hoisted(() => ({
  switched: false,
  read: vi.fn(async () => ({ uin: 1n, uid: 'u_self', nick: '合成账号', avatarUrl: '' })),
}));
const detailRows = vi.hoisted(() => {
  const host = {
    msgId: 9007199254740993n,
    msgSeq: 2n,
    sendTime: 1792461600n,
    senderUid: 'fixture_sender',
    senderUin: 1n,
    elements: [] as RenderElement[],
  };
  const groupOriginal = {
    ...host,
    msgId: 9007199254740995n,
    msgSeq: 1n,
    sendTime: 1792461500n,
    senderUid: 'u_original',
    senderUin: 2n,
    targetGroupCode: '123',
  };
  const c2cOriginal = {
    ...host,
    msgId: groupOriginal.msgId,
    msgSeq: 120n,
    clientSeq: 7n,
    sendTime: groupOriginal.sendTime,
    senderUid: groupOriginal.senderUid,
    senderUin: groupOriginal.senderUin,
    targetUid: 'u_peer',
  };
  return {
    host,
    groupOriginal,
    c2cOriginal,
    groupById: vi.fn(async (_conv: string, id: bigint) => {
      if (id === host.msgId) return { ...host, targetGroupCode: '123' };
      return id === groupOriginal.msgId ? groupOriginal : null;
    }),
    c2cById: vi.fn(async () => ({ ...host, targetUid: 'u_peer' })),
    groupBySeq: vi.fn(async (..._args: unknown[]) => [groupOriginal]),
    c2cBySeq: vi.fn(async (..._args: unknown[]) => [c2cOriginal]),
    resolveC2cSeq: vi.fn(async (..._args: unknown[]) => 120n),
  };
});
const browseGroup = vi.hoisted(() => vi.fn());
const getMembersByUids = vi.hoisted(() =>
  vi.fn(
    async (_group: bigint, _uids: string[]) =>
      [] as Array<{
        uid: string;
        groupCode: bigint;
        uin: bigint;
        card: string;
        nick: string;
        adminFlag: number;
      }>,
  ),
);
const dataline = vi.hoisted(() => ({
  hasTable: vi.fn(async () => true),
  listNewestHistory: vi.fn(),
}));
const extraMocks = vi.hoisted(() => ({
  getMsgDecoration: vi.fn(async (_msgId: bigint) => null as Record<string, unknown> | null),
  listCategories: vi.fn(async () => [
    { id: 1, name: '同学', buddyCount: 2, sortOrder: 1 },
    { id: 2, name: '家人', buddyCount: 1, sortOrder: 2 },
  ]),
  listBuddies: vi.fn(async () => [
    { uid: 'u_peer', qid: '', uin: 123456n, categoryId: 1 },
    { uid: 'u_fam', qid: '', uin: 654321n, categoryId: 2 },
  ]),
  listAllGroups: vi.fn(async () => [] as Array<Record<string, unknown>>),
  getGroupDetail: vi.fn(async (_gc: bigint) => null as Record<string, unknown> | null),
  listUserGroups: vi.fn(
    async (_uid: string) => [] as Array<{ groupCode: bigint; adminFlag: number }>,
  ),
  getEssenceMessages: vi.fn(async () => [] as Array<Record<string, unknown>>),
  getEssencePageWithContent: vi.fn(async () => ({
    complete: true,
    messages: [] as Array<Record<string, unknown>>,
  })),
  gapFetch: vi.fn(async () => ({
    ok: true,
    fetched: 0,
    nextStartSeq: null,
    messages: [] as Array<Record<string, unknown>>,
  })),
  profilesByUids: vi.fn(async (_uids: string[]) => [
    { uid: 'u_peer', uin: 123456n, nick: 'Peer', remark: '同学甲', qid: '' },
  ]),
  searchContacts: vi.fn(
    async (_kw: string, _pinyin?: boolean) =>
      [] as Array<{ uid: string; uin: string; nick: string; remark: string; isFriend: boolean }>,
  ),
  searchGroupWithBudget: vi.fn(async () => ({
    hits: [] as Array<Record<string, unknown>>,
    timedOut: false,
  })),
  searchBuddyWithBudget: vi.fn(async () => ({
    hits: [] as Array<Record<string, unknown>>,
    timedOut: false,
  })),
  searchInGroupWithBudget: vi.fn(async () => ({
    hits: [] as Array<Record<string, unknown>>,
    timedOut: false,
  })),
  searchInBuddyWithBudget: vi.fn(async () => ({
    hits: [] as Array<Record<string, unknown>>,
    timedOut: false,
  })),
  rankMyGroupsByActivity: vi.fn(async () => ({
    windowStart: null,
    windowEnd: null,
    by: 'me' as const,
    items: [] as Array<{ groupCode: string; groupName: string; count: number }>,
  })),
  getHistoryPage: vi.fn(async () => [] as Array<Record<string, unknown>>),
}));

vi.mock('../src/main/context/app_context', async () => {
  const { MsgService } = await import('@weq/service');
  const context = {
    account: { context: { uin: '1' } },
    bootstrap: { userConfig: { getSettings: () => ({ autoAttachQq: true }) } },
    services: {
      accountConfig: { getRecord: () => ({ configId: 'fixture', qqOnline: true, qqPid: 1234 }) },
      gapHistory: { findByMsgId: cacheRead, fetch: extraMocks.gapFetch },
      profile: {
        getSelfProfile: profileRead,
        getCachedSelfProfile: profileCache.read,
        getProfileByUin: async (uin: bigint) =>
          uin === 123456n ? { uid: 'u_peer', uin: 123456n, nick: 'Peer' } : null,
        nicksByUids: async () => ({}),
        profilesByUids: extraMocks.profilesByUids,
        searchContacts: extraMocks.searchContacts,
        listBuddies: extraMocks.listBuddies,
        listCategories: extraMocks.listCategories,
      },
      recentContacts: { getRecentContact: async () => recentContacts },
      groupInfo: {
        listAllGroups: extraMocks.listAllGroups,
        getGroupDetail: extraMocks.getGroupDetail,
        listUserGroups: extraMocks.listUserGroups,
        getEssenceMessages: extraMocks.getEssenceMessages,
        getEssencePageWithContent: extraMocks.getEssencePageWithContent,
        rankMyGroupsByActivity: extraMocks.rankMyGroupsByActivity,
        getMembersByUids,
      },
      msgSearch: {
        searchGroupWithBudget: extraMocks.searchGroupWithBudget,
        searchBuddyWithBudget: extraMocks.searchBuddyWithBudget,
        searchInGroupConversationWithBudget: extraMocks.searchInGroupWithBudget,
        searchInBuddyConversationWithBudget: extraMocks.searchInBuddyWithBudget,
      },
      msgs: Object.assign(
        new MsgService({
          groupMsgs: { listBySeqsInPartition: detailRows.groupBySeq, browse: browseGroup },
          c2cMsgs: {
            browse: async () => [],
            listBySeqsInPartition: detailRows.c2cBySeq,
            resolveReplySeq: detailRows.resolveC2cSeq,
          },
          datalineMsgs: dataline,
          uidMap: { sortNoByUid: (uid: string) => (uid === 'u_peer' ? 55n : undefined) },
          msgDbPath: 'fixture',
        } as never),
        {
          getGroupMessageById: detailRows.groupById,
          getC2cMessageById: detailRows.c2cById,
          getLocalMessagePage: localMessagePage,
          getGroupBefore: legacyBefore,
          getHistoryPage: extraMocks.getHistoryPage,
          getMsgDecoration: extraMocks.getMsgDecoration,
        },
      ),
    },
  };
  return {
    getAppContext: () => (profileCache.switched ? { ...context, services: {} } : context),
  };
});

it('聊天翻页把同序号边界的原始 ID 与时间传回存储层', async () => {
  const tool = AI_TOOLS.find((item) => item.name === 'get_messages')!;
  const args = { kind: 'group', conv: '123', limit: 1, includeIds: true };
  const [message] = await localMessagePage();
  const next = { ...message!, msgId: 9007199254740992n };
  localMessagePage.mockResolvedValueOnce([message!, next]).mockResolvedValueOnce([next]);
  const first = (await tool.run({ ...args, before: '' })) as { nextBefore: string };
  expect(first.nextBefore).toBe('v1:2:1792461600:9007199254740993');
  const page = await tool.run({ ...args, before: first.nextBefore });
  expect(localMessagePage).toHaveBeenLastCalledWith('group', '123', 2, {
    msgId: 9007199254740993n,
    msgSeq: 2n,
    sendTime: 1792461600n,
  });
  expect(page).toMatchObject({ hasMore: false, messages: [{ msgId: '9007199254740992' }] });
  expect(await tool.run({ ...args, before: '2' })).toMatchObject({ hasMore: false, messages: [] });
  expect(legacyBefore).toHaveBeenLastCalledWith('123', 2n, 2);
});

it('uses the group card for a message sender and deduplicates the member lookup', async () => {
  const tool = AI_TOOLS.find((item) => item.name === 'get_messages')!;
  const [message] = await localMessagePage();
  const sender = { ...message!, senderUid: 'u_other', senderUin: 2n };
  localMessagePage.mockResolvedValueOnce([sender, { ...sender, msgId: sender.msgId - 1n }]);
  getMembersByUids.mockResolvedValueOnce([
    {
      uid: 'u_other',
      groupCode: 123n,
      uin: 2n,
      card: '群名片',
      nick: '全局昵称',
      adminFlag: 0,
    },
  ]);
  const result = await tool.run({
    kind: 'group',
    conv: '123',
    limit: 2,
    before: '',
    includeIds: false,
  });
  expect(result).toMatchObject({ messages: [{ sender: '群名片' }, { sender: '群名片' }] });
  expect(getMembersByUids).toHaveBeenLastCalledWith(123n, ['u_other']);
});

it('按北京时间读取历史日期并在同秒消息之间继续翻页', async () => {
  const tool = AI_TOOLS.find((item) => item.name === 'get_messages_by_date')!;
  const start = Date.parse('2020-06-01T00:00:00+08:00') / 1000;
  const row = { ...detailRows.host, sendTime: BigInt(start), targetGroupCode: '123' };
  const older = { ...row, msgId: row.msgId - 1n };
  browseGroup.mockResolvedValueOnce([
    { rowId: '9007199254740993', message: row },
    { rowId: '9007199254740992', message: older },
  ]);
  browseGroup.mockResolvedValueOnce([{ rowId: '9007199254740992', message: older }]);
  const args = { kind: 'group', conv: '123', date: '2020-06-01', limit: 1, includeIds: true };
  const first = (await tool.run({ ...args, before: '' })) as { nextBefore: string };
  expect(first).toMatchObject({ hasMore: true, messages: [{ msgId: String(row.msgId) }] });
  expect(browseGroup).toHaveBeenLastCalledWith('123', { start, end: start + 86399 }, undefined, 2);
  const page = await tool.run({ ...args, before: first.nextBefore });
  expect(browseGroup).toHaveBeenLastCalledWith(
    '123',
    { start, end: start + 86399 },
    { time: start, rowId: '9007199254740993' },
    2,
  );
  expect(page).toMatchObject({ hasMore: false, messages: [{ msgId: String(older.msgId) }] });
  expect(page).not.toHaveProperty('nextBefore');
  await expect(tool.run({ ...args, date: '2020-06-02', before: first.nextBefore })).rejects.toThrow(
    '游标无效',
  );
});

import { AI_TOOLS } from '../src/main/mcp/tools';
import { elementAiPayload, elementToAiText, mentionAllKind } from '../src/main/mcp/msg_rich';

it('distinguishes native group-wide reminders from text and messages with a body', () => {
  const at: RenderElement = { type: 'at', data: { atTargetUid: 'all', textContent: '@全体成员' } };
  const text = (textContent: string): RenderElement => ({ type: 'text', data: { textContent } });
  expect(mentionAllKind([text('@全体成员')])).toBeUndefined();
  expect(mentionAllKind([{ ...at, data: { ...at.data, atTargetUid: 'u_peer' } }])).toBeUndefined();
  expect(mentionAllKind([at, text('  '), { type: 'reply', data: {} }])).toBe('only');
  expect(mentionAllKind([at, text('报名截至周五')])).toBe('with_content');
});

it('lists directly readable conversation keys without guessing for aggregate or missing targets', async () => {
  const tool = AI_TOOLS.find((item) => item.name === 'list_conversations')!;
  const result = (await tool.run({ limit: 10 })) as object[];
  expect(result).toHaveLength(4);
  expect(result[0]).toMatchObject({ conv: '456', kind: 'group', targetUid: '456', targetUin: '0' });
  expect(result[1]).toMatchObject({ conv: 'u_peer', kind: 'c2c', targetUid: 'u_peer' });
  expect(result[2]).not.toHaveProperty('kind');
  expect(result[3]).not.toHaveProperty('conv');
});

it('returns exact source time and sender identity with message IDs without SQL', async () => {
  const tool = AI_TOOLS.find((item) => item.name === 'get_messages')!;
  const args = { kind: 'group', conv: '123', limit: 100, before: '' };
  const result = (await tool.run({ ...args, includeIds: true })) as { messages: object[] };
  expect(result.messages[0]).toMatchObject({
    msgId: '9007199254740993',
    sendTime: '1792461600',
    senderUid: 'fixture_sender',
    mine: true,
  });
  const compact = (await tool.run({ ...args, includeIds: false })) as { messages: object[] };
  expect(compact.messages[0]).not.toHaveProperty('sendTime');
  expect(compact.messages[0]).not.toHaveProperty('senderUid');
  expect(profileRead).not.toHaveBeenCalled();
});

it('历史摘要包含之后又收到新消息的会话，并报告实际覆盖范围', async () => {
  const tool = AI_TOOLS.find((item) => item.name === 'get_daily_digest')!;
  const start = BigInt(Date.parse('2020-06-01T00:00:00+08:00') / 1000);
  browseGroup.mockResolvedValueOnce([
    { rowId: '1', message: { ...detailRows.host, sendTime: start, targetGroupCode: '456' } },
  ]);
  expect(await tool.run({ date: '2020-06-01' })).toMatchObject({
    totals: { conversationsTouched: 1, friendsIChattedWith: 0 },
    groups: [{ groupCode: '456', totalCount: 1 }],
    coverage: { conversationsScanned: 2, messagesLimited: false },
  });
});

it('可从本地消息发现已离开最近列表的数据线设备', async () => {
  const tool = AI_TOOLS.find((item) => item.name === 'list_dataline_conversations')!;
  dataline.listNewestHistory.mockImplementation(async ({ uid }: { uid: string }) =>
    uid === 'u_Wcc5rknRRqRO8y5gxMD6sA' ? [detailRows.host] : [],
  );
  expect(await tool.run({ limit: 1 })).toMatchObject({
    count: 1,
    sessions: [{ device: '我的手机', conv: 'u_Wcc5rknRRqRO8y5gxMD6sA', lastSeq: '2' }],
  });
  dataline.hasTable.mockResolvedValueOnce(false);
  expect(await tool.run({ limit: 1 })).toMatchObject({ count: 0, sessions: [] });
});

it('returns the same raw time in read-only message details', async () => {
  const tool = AI_TOOLS.find((item) => item.name === 'get_message_details')!;
  expect(
    await tool.run({
      kind: 'group',
      conv: '123',
      msgId: '9007199254740993',
      includePayload: false,
      includeMedia: false,
    }),
  ).toMatchObject({
    found: true,
    kind: 'group',
    conv: '123',
    msgId: '9007199254740993',
    sendTime: '1792461600',
    senderUid: 'fixture_sender',
    mine: true,
  });
  expect(profileRead).not.toHaveBeenCalled();
  expect(cacheRead).toHaveBeenCalledWith('9007199254740993', { recalledOnly: true });
});

function quotedReply(origMsgSeq: number, origMsgIndex = 0): RenderElement {
  return {
    type: 'reply',
    data: {
      elementId: 1n,
      isSender: false,
      subType: 0,
      origMsgId: 72057594037927937n,
      origMsgSeq,
      origMsgIndex,
      origMsgTime: 1792461500,
      origSenderUid: 'u_original',
      origSenderUin: 2,
      origElements: [{ type: 'text', data: { textContent: '原引文' } }],
    },
  };
}

const readReplyDetail = (kind: 'group' | 'c2c', conv: string, includePayload = true) =>
  AI_TOOLS.find((item) => item.name === 'get_message_details')!.run({
    kind,
    conv,
    msgId: String(detailRows.host.msgId),
    includePayload,
    includeMedia: false,
  });

it('resolves a group reply to an exact 64-bit message ID that can be read back', async () => {
  detailRows.groupById.mockResolvedValueOnce({
    ...detailRows.host,
    targetGroupCode: '123',
    elements: [quotedReply(1)],
  });
  const result = await readReplyDetail('group', '123');
  const original = { msgId: '9007199254740995', msgSeq: '1', sendTime: '1792461500' };
  expect(result).toMatchObject({
    elements: [{ payload: { origMsgId: '72057594037927937', origMsgSeq: '1', original } }],
  });
  expect(detailRows.groupBySeq).toHaveBeenLastCalledWith('123', [1n]);
  const tool = AI_TOOLS.find((item) => item.name === 'get_message_details')!;
  expect(
    await tool.run({
      kind: 'group',
      conv: '123',
      msgId: original.msgId,
      includePayload: false,
      includeMedia: false,
    }),
  ).toMatchObject({ found: true, ...original });
});

it('keeps only the preview on ambiguous or mismatched matches and skips lookup without payload', async () => {
  const host = { ...detailRows.host, targetGroupCode: '123', elements: [quotedReply(1)] };
  detailRows.groupById.mockResolvedValueOnce(host);
  detailRows.groupBySeq.mockResolvedValueOnce([
    detailRows.groupOriginal,
    { ...detailRows.groupOriginal, msgId: 42n },
  ]);
  const ambiguous = await readReplyDetail('group', '123');
  expect(ambiguous).toMatchObject({ elements: [{ payload: { quoteText: '原引文' } }] });
  expect(ambiguous).not.toHaveProperty('elements.0.payload.original');

  detailRows.groupById.mockResolvedValueOnce(host);
  detailRows.groupBySeq.mockResolvedValueOnce([{ ...detailRows.groupOriginal, senderUin: 3n }]);
  expect(await readReplyDetail('group', '123')).not.toHaveProperty('elements.0.payload.original');

  const lookups = detailRows.groupBySeq.mock.calls.length;
  detailRows.groupById.mockResolvedValueOnce(host);
  expect(await readReplyDetail('group', '123', false)).not.toHaveProperty('elements.0.payload');
  detailRows.groupById.mockResolvedValueOnce(host);
  expect(await readReplyDetail('group', '999')).toMatchObject({ found: false });
  expect(detailRows.groupBySeq).toHaveBeenCalledTimes(lookups);
});

it('uses the conversation sequence or resolves the sender-local sequence for private replies', async () => {
  const host = { ...detailRows.host, targetUid: 'u_peer', msgSeq: 125n };
  const expected = { elements: [{ payload: { original: { msgSeq: '120' } } }] };
  const resolutions = detailRows.resolveC2cSeq.mock.calls.length;
  detailRows.c2cById.mockResolvedValueOnce({ ...host, elements: [quotedReply(7, 120)] });
  expect(await readReplyDetail('c2c', 'u_peer')).toMatchObject(expected);
  expect(detailRows.resolveC2cSeq).toHaveBeenCalledTimes(resolutions);

  detailRows.c2cById.mockResolvedValueOnce({ ...host, elements: [quotedReply(7)] });
  expect(await readReplyDetail('c2c', 'u_peer')).toMatchObject(expected);
  expect(detailRows.resolveC2cSeq).toHaveBeenLastCalledWith(
    { sortNo: 55n },
    7n,
    2n,
    1792461500n,
    'u_original',
  );
  expect(detailRows.c2cBySeq).toHaveBeenLastCalledWith({ sortNo: 55n }, [120n]);
});

it('本人资料返回原字段，切换账号后拒绝旧读取结果', async () => {
  const tool = AI_TOOLS.find((item) => item.name === 'get_self_profile')!;
  expect(await tool.run({})).toMatchObject({ uin: '1', uid: 'u_self', nick: '合成账号' });
  profileCache.read.mockImplementationOnce(async () => {
    profileCache.switched = true;
    return { uin: 1n, uid: 'u_self', nick: '旧账号', avatarUrl: '' };
  });
  try {
    await expect(tool.run({})).rejects.toThrow('账号或数据源已切换');
  } finally {
    profileCache.switched = false;
  }
});

it('get_message_details supports msgSeq lookup and c2c uin resolution', async () => {
  const tool = AI_TOOLS.find((item) => item.name === 'get_message_details')!;
  const parse = (input: Record<string, unknown>) => tool.run(tool.input.parse(input));

  // Single match by msgSeq in group
  detailRows.groupBySeq.mockResolvedValueOnce([detailRows.groupOriginal]);
  const single = await parse({ kind: 'group', conv: '123', msgSeq: '1', includeMedia: false });
  expect(single).toMatchObject({
    found: true,
    kind: 'group',
    conv: '123',
    msgId: String(detailRows.groupOriginal.msgId),
    msgSeq: '1',
  });

  // Multiple rows sharing the same msgSeq return candidates
  const second = { ...detailRows.groupOriginal, msgId: detailRows.groupOriginal.msgId + 1n };
  detailRows.groupBySeq.mockResolvedValueOnce([detailRows.groupOriginal, second]);
  const multi = await parse({ kind: 'group', conv: '123', msgSeq: '1', includeMedia: false });
  expect(multi).toMatchObject({
    found: false,
    ambiguous: true,
    candidates: [
      expect.objectContaining({ msgId: String(detailRows.groupOriginal.msgId) }),
      expect.objectContaining({ msgId: String(second.msgId) }),
    ],
  });

  // C2C accepts numeric QQ uin and resolves to uid before querying
  detailRows.c2cBySeq.mockResolvedValueOnce([detailRows.c2cOriginal]);
  const byUin = await parse({ kind: 'c2c', conv: '123456', msgSeq: '120', includeMedia: false });
  expect(byUin).toMatchObject({
    found: true,
    kind: 'c2c',
    conv: 'u_peer',
    msgSeq: '120',
  });

  // Neither msgId nor msgSeq throws readable error
  await expect(parse({ kind: 'group', conv: '123', includeMedia: false })).rejects.toThrow(
    '请提供 msgId 或 msgSeq',
  );
});

it('get_message_details returns decoration (40801), reaction emojiType, and Ark summaries', async () => {
  const tool = AI_TOOLS.find((item) => item.name === 'get_message_details')!;
  const arkRaw = JSON.stringify({
    app: 'com.tencent.structmsg',
    prompt: '[分享] 测试文章',
    meta: {
      news: {
        tag: '知乎',
        title: 'WeQ MCP 升级说明',
        desc: '支持卡片摘要与装扮详情',
        jumpUrl: 'https://example.test/post',
      },
    },
  });
  const giftRaw = JSON.stringify({
    app: 'com.tencent.giftmall.giftark',
    meta: { giftData: { giftName: '玫瑰', giftMsg: '祝顺利' } },
  });
  detailRows.groupById.mockResolvedValueOnce({
    ...detailRows.host,
    targetGroupCode: '123',
    elements: [
      { type: 'ark', data: { arkData: arkRaw } },
      { type: 'ark', data: { arkData: giftRaw } },
    ],
    setEmojiList: [
      { emojiId: '128077', emojiType: 2, setNum: 3, isSelfSet: true },
      { emojiId: '76', emojiType: 1, setNum: 1, isSelfSet: false },
    ],
  } as never);
  extraMocks.getMsgDecoration.mockResolvedValueOnce({
    bubbleId: 101,
    fontId: 202,
    widgetId: 303,
    fontId1Raw: 202,
    fontId2Raw: 65536,
    fontSizeRaw: 2000,
  });

  const result = await tool.run(
    tool.input.parse({
      kind: 'group',
      conv: '123',
      msgId: String(detailRows.host.msgId),
      includeMedia: false,
    }),
  );
  expect(result).toMatchObject({
    found: true,
    text: '[卡片: 知乎: WeQ MCP 升级说明 - 支持卡片摘要与装扮详情] [礼物] 玫瑰 祝顺利',
    decoration: {
      bubbleId: 101,
      fontId: 202,
      widgetId: 303,
      fontId1Raw: 202,
      fontId2Raw: 65536,
      fontSizeRaw: 2000,
      fontSizeEffect: 'huge',
    },
    reactions: [
      { emojiId: '128077', emojiType: 2, emojiTypeLabel: 'unicode', count: 3, mine: true },
      { emojiId: '76', emojiType: 1, emojiTypeLabel: 'sysface', count: 1, mine: false },
    ],
    elements: [
      {
        kind: 'ark',
        payload: {
          source: '知乎',
          title: 'WeQ MCP 升级说明',
          desc: '支持卡片摘要与装扮详情',
          jump: 'https://example.test/post',
        },
      },
      {
        kind: 'ark',
        payload: { gift: { kind: 'direct', name: '玫瑰', message: '祝顺利' } },
      },
    ],
  });
  expect(elementToAiText({ type: 'ark', data: { arkData: arkRaw } } as RenderElement)).toContain(
    'WeQ MCP 升级说明',
  );
  expect(
    elementAiPayload({ type: 'ark', data: { arkData: arkRaw } } as RenderElement),
  ).toMatchObject({ title: 'WeQ MCP 升级说明' });
});

it('list_buddies/search_buddies include categoryName and list_groups/get_group_info include selfRole', async () => {
  const listBuddies = AI_TOOLS.find((item) => item.name === 'list_buddies')!;
  const searchBuddies = AI_TOOLS.find((item) => item.name === 'search_buddies')!;
  expect(await listBuddies.run(listBuddies.input.parse({}))).toMatchObject([
    { uid: 'u_peer', categoryId: 1, categoryName: '同学' },
    { uid: 'u_fam', categoryId: 2, categoryName: '家人' },
  ]);
  expect(await searchBuddies.run(searchBuddies.input.parse({ query: 'Peer' }))).toMatchObject([
    { uid: 'u_peer', categoryId: 1, categoryName: '同学' },
  ]);

  const makeGroup = (code: bigint, name: string, ownerUid: string) => ({
    groupCode: code,
    groupName: name,
    pinnedAnnounce: '',
    description: '',
    remark: '',
    ownerUid,
    createTime: 0,
    maxMemberCount: 500,
    memberCount: 10,
    labels: [],
    entranceQ: '',
    leaveFlag: 0,
    customLabels: [],
  });
  const groups = [
    makeGroup(100n, '我建的群', 'u_self'),
    makeGroup(200n, '我管理的群', 'u_other'),
    makeGroup(300n, '普通群', 'u_other'),
  ];
  extraMocks.listAllGroups.mockResolvedValueOnce(groups);
  extraMocks.listUserGroups.mockResolvedValueOnce([
    { groupCode: 200n, adminFlag: 1 },
    { groupCode: 300n, adminFlag: 0 },
  ]);
  const listGroups = AI_TOOLS.find((item) => item.name === 'list_groups')!;
  expect(await listGroups.run(listGroups.input.parse({}))).toMatchObject([
    { groupCode: '100', selfRole: 'owner' },
    { groupCode: '200', selfRole: 'admin' },
    { groupCode: '300', selfRole: 'member' },
  ]);

  extraMocks.getGroupDetail.mockResolvedValueOnce(groups[1]!);
  extraMocks.listUserGroups.mockResolvedValueOnce([{ groupCode: 200n, adminFlag: 1 }]);
  const groupInfo = AI_TOOLS.find((item) => item.name === 'get_group_info')!;
  expect(await groupInfo.run(groupInfo.input.parse({ groupCode: '200' }))).toMatchObject({
    found: true,
    groupCode: '200',
    selfRole: 'admin',
  });
});

it('get_group_essence supports online paging and fetch_history_window resolves c2c uin', async () => {
  const essence = AI_TOOLS.find((item) => item.name === 'get_group_essence')!;
  extraMocks.getEssencePageWithContent.mockResolvedValueOnce({
    complete: true,
    messages: [
      {
        msgSeq: 42,
        senderUin: '10002',
        senderNick: '群友',
        senderTime: 1792461600,
        operatorUin: '10001',
        operatorNick: '群主',
        operatorTime: 1792461700,
        content: [
          { type: 1, text: '精华正文' },
          { type: 3, imageUrl: 'https://example.test/a.png' },
        ],
        canRemove: true,
      },
    ],
  });
  const online = await essence.run(
    essence.input.parse({ groupCode: '123', online: true, pageStart: 0, limit: 10 }),
  );
  expect(online).toMatchObject({
    source: 'online',
    groupCode: '123',
    complete: true,
    count: 1,
    items: [{ msgSeq: '42', sender: '群友', operator: '群主', text: '精华正文 [图片]' }],
  });

  const fetchHistory = AI_TOOLS.find((item) => item.name === 'fetch_history_window')!;
  extraMocks.gapFetch.mockResolvedValueOnce({
    ok: true,
    fetched: 1,
    nextStartSeq: null,
    messages: [
      {
        sendTime: '1792461600',
        msgSeq: '50',
        senderUin: '123456',
        elements: [{ type: 'text', data: { textContent: '漫游消息' } }],
      },
    ],
  });
  const windowRes = await fetchHistory.run(
    fetchHistory.input.parse({ kind: 'c2c', conv: '123456', startSeq: 48, endSeq: 52 }),
  );
  expect(extraMocks.gapFetch).toHaveBeenCalledWith('c2c', 'u_peer', 48, 52);
  expect(windowRes).toMatchObject({
    ok: true,
    conv: 'u_peer',
    fetched: 1,
    messages: [{ msgSeq: '50', text: '漫游消息' }],
  });
});

it('find_contact 和 search_buddies 突破最近 200 与好友 500 截断，list_conversations 支持按 kind 过滤', async () => {
  const manyBuddies = Array.from({ length: 530 }, (_, i) => ({
    uid: `u_b_${i}`,
    qid: i === 527 ? 'target_qid' : '',
    uin: BigInt(200000 + i),
    categoryId: 1,
  }));
  extraMocks.listBuddies.mockResolvedValueOnce(manyBuddies).mockResolvedValueOnce(manyBuddies);
  extraMocks.profilesByUids
    .mockResolvedValueOnce(
      manyBuddies.slice(0, 500).map((b, i) => ({
        uid: b.uid,
        uin: b.uin,
        nick: `路人${i}`,
        remark: '',
        qid: '',
      })),
    )
    .mockResolvedValueOnce(
      manyBuddies.slice(500).map((b, i) => ({
        uid: b.uid,
        uin: b.uin,
        nick: i === 27 ? '目标昵称' : `路人${500 + i}`,
        remark: i === 27 ? '深处好友' : '',
        qid: b.qid,
      })),
    )
    .mockResolvedValueOnce(
      manyBuddies.slice(0, 500).map((b, i) => ({
        uid: b.uid,
        uin: b.uin,
        nick: `路人${i}`,
        remark: '',
        qid: '',
      })),
    )
    .mockResolvedValueOnce(
      manyBuddies.slice(500).map((b, i) => ({
        uid: b.uid,
        uin: b.uin,
        nick: i === 27 ? '目标昵称' : `路人${500 + i}`,
        remark: i === 27 ? '深处好友' : '',
        qid: b.qid,
      })),
    );

  const findContact = AI_TOOLS.find((item) => item.name === 'find_contact')!;
  const found = (await findContact.run(findContact.input.parse({ query: '深处好友' }))) as {
    people: Array<Record<string, unknown>>;
  };
  expect(found.people).toMatchObject([
    { uid: 'u_b_527', uin: '200527', name: '深处好友', isFriend: true },
  ]);

  const searchBuddies = AI_TOOLS.find((item) => item.name === 'search_buddies')!;
  expect(await searchBuddies.run(searchBuddies.input.parse({ query: '深处好友' }))).toMatchObject([
    { uid: 'u_b_527', remark: '深处好友', nick: '目标昵称' },
  ]);

  const listConvs = AI_TOOLS.find((item) => item.name === 'list_conversations')!;
  const c2cOnly = (await listConvs.run(listConvs.input.parse({ kind: 'c2c', limit: 10 }))) as Array<
    Record<string, unknown>
  >;
  expect(c2cOnly).toHaveLength(2);
  expect(c2cOnly[0]).toMatchObject({ kind: 'c2c', conv: 'u_peer' });
  const groupOnly = (await listConvs.run(
    listConvs.input.parse({ kind: 'group', limit: 10 }),
  )) as Array<Record<string, unknown>>;
  expect(groupOnly).toHaveLength(1);
  expect(groupOnly[0]).toMatchObject({ kind: 'group', conv: '456' });
});

it('search_messages / find_people_who_mentioned 透传 mineOnly、日期与游标，get_messages 支持 aroundMsgId', async () => {
  const searchMessages = AI_TOOLS.find((item) => item.name === 'search_messages')!;
  extraMocks.searchGroupWithBudget.mockResolvedValueOnce({
    hits: [
      {
        msgId: 9002n,
        chatType: 2,
        targetUid: '938162139',
        senderUid: 'u_self',
        content: '技术垄断导致固化',
        sendTime: 1796911200n,
        fileName: '',
        msgSeq: 2n,
      },
      {
        msgId: 9001n,
        chatType: 2,
        targetUid: '938162139',
        senderUid: 'u_self',
        content: '更早一次技术讨论',
        sendTime: 1796911100n,
        fileName: '',
        msgSeq: 1n,
      },
    ],
    timedOut: false,
  });

  const searchRes = (await searchMessages.run(
    searchMessages.input.parse({
      keyword: '技术',
      extraKeywords: ['固化'],
      scope: 'group',
      mineOnly: true,
      startDate: '2026-12-01',
      endDate: '2026-12-12',
      limit: 1,
    }),
  )) as Record<string, unknown>;
  expect(extraMocks.searchGroupWithBudget).toHaveBeenCalledWith(
    '技术',
    2,
    expect.any(Object),
    expect.objectContaining({
      sort: 'recent',
      bounds: expect.objectContaining({
        senderUid: 'u_self',
        extraKeywords: ['固化'],
      }),
    }),
  );
  expect(searchRes).toMatchObject({
    hasMore: true,
    nextBefore: 's1:1796911200:9002',
    hits: [{ msgId: '9002', mine: true }],
  });

  const findPeople = AI_TOOLS.find((item) => item.name === 'find_people_who_mentioned')!;
  extraMocks.searchGroupWithBudget.mockResolvedValueOnce({
    hits: [
      {
        msgId: 9002n,
        chatType: 2,
        targetUid: '938162139',
        senderUid: 'u_self',
        content: '最近一条样本',
        sendTime: 1796911200n,
        fileName: '',
        msgSeq: 2n,
      },
      {
        msgId: 9001n,
        chatType: 2,
        targetUid: '938162139',
        senderUid: 'u_self',
        content: '更早一条样本',
        sendTime: 1796911100n,
        fileName: '',
        msgSeq: 1n,
      },
    ],
    timedOut: false,
  });
  const peopleRes = await findPeople.run(
    findPeople.input.parse({
      keyword: '技术',
      scope: 'group',
      mineOnly: true,
      samplesPerPerson: 2,
    }),
  );
  expect(peopleRes).toMatchObject({
    mineOnly: true,
    totalHits: 2,
    items: [
      {
        name: '我',
        hits: 2,
        sampleKind: 'group',
        sampleConv: '938162139',
        sampleMsgId: '9002',
        samples: [{ msgId: '9002' }, { msgId: '9001' }],
      },
    ],
  });

  const getMessages = AI_TOOLS.find((item) => item.name === 'get_messages')!;
  extraMocks.getHistoryPage
    .mockResolvedValueOnce([
      {
        msgId: 9007199254740992n,
        msgSeq: 1n,
        sendTime: 1792461590n,
        senderUid: 'u_other',
        senderUin: 2n,
        targetGroupCode: '123',
        elements: [{ type: 'text', data: { textContent: '上一句' } }],
      },
    ])
    .mockResolvedValueOnce([
      {
        msgId: 9007199254740994n,
        msgSeq: 3n,
        sendTime: 1792461610n,
        senderUid: 'u_other',
        senderUin: 2n,
        targetGroupCode: '123',
        elements: [{ type: 'text', data: { textContent: '下一句' } }],
      },
    ]);
  const aroundRes = await getMessages.run(
    getMessages.input.parse({
      kind: 'group',
      conv: '123',
      aroundMsgId: '9007199254740993',
      context: 2,
      includeIds: true,
    }),
  );
  expect(aroundRes).toMatchObject({
    found: true,
    aroundMsgId: '9007199254740993',
    hasMore: false,
    hasMoreAfter: false,
    messages: [
      { msgId: '9007199254740992', text: '上一句' },
      { msgId: '9007199254740993', anchor: true },
      { msgId: '9007199254740994', text: '下一句' },
    ],
  });

  const rankGroups = AI_TOOLS.find((item) => item.name === 'rank_my_groups_by_activity')!;
  extraMocks.rankMyGroupsByActivity.mockImplementationOnce(
    async (
      _days: number,
      _by: 'me' | 'all',
      _win: unknown,
      opts?: {
        onProgress?: (
          items: Array<{ groupCode: string; groupName: string; count: number }>,
        ) => void;
      },
    ) => {
      opts?.onProgress?.([{ groupCode: '938162139', groupName: '测试群', count: 42 }]);
      throw new DOMException('timeout', 'TimeoutError');
    },
  );
  expect(await rankGroups.run(rankGroups.input.parse({ days: 0 }))).toMatchObject({
    timedOut: true,
    partial: true,
    activeGroups: 1,
    items: [{ rank: 1, groupCode: '938162139', count: 42 }],
  });
});

it('覆盖 diff-review 边界：无 profile 好友兜底、资料缓存检索、裸 QQ 会话路由、相关性跨路排序与限时分段标签', async () => {
  const searchBuddies = AI_TOOLS.find((item) => item.name === 'search_buddies')!;
  const noProfileHit = (await searchBuddies.run(
    searchBuddies.input.parse({ query: '654321' }),
  )) as Array<Record<string, unknown>>;
  expect(noProfileHit).toEqual([
    expect.objectContaining({ uid: 'u_fam', uin: '654321', categoryId: 2, categoryName: '家人' }),
  ]);
  const directAll = (await searchBuddies.run({} as never)) as Array<Record<string, unknown>>;
  expect(directAll.map((r) => r.uid)).toEqual(['u_peer', 'u_fam']);

  const findContact = AI_TOOLS.find((item) => item.name === 'find_contact')!;
  extraMocks.searchContacts.mockClear();
  extraMocks.searchContacts.mockResolvedValueOnce([
    { uid: 'u_cached_only', uin: '777888', nick: '群友路人', remark: '', isFriend: false },
  ]);
  const contactRes = (await findContact.run(findContact.input.parse({ query: '群友路人' }))) as {
    people: Array<Record<string, unknown>>;
  };
  expect(extraMocks.searchContacts).toHaveBeenCalledWith('群友路人', false);
  expect(contactRes.people).toMatchObject([
    { uid: 'u_cached_only', uin: '777888', nick: '群友路人', isFriend: false },
  ]);

  const searchMessages = AI_TOOLS.find((item) => item.name === 'search_messages')!;
  extraMocks.searchInBuddyWithBudget.mockClear();
  extraMocks.searchGroupWithBudget.mockClear();
  extraMocks.searchInBuddyWithBudget.mockResolvedValueOnce({
    hits: [
      {
        msgId: 18446744073709551615n,
        chatType: 1,
        targetUid: 'u_peer',
        senderUid: 'u_peer',
        content: '私聊命中超大 msgId',
        sendTime: 1796911200n,
        fileName: '',
        msgSeq: 1n,
      },
      {
        msgId: 100n,
        chatType: 1,
        targetUid: 'u_peer',
        senderUid: 'u_peer',
        content: '第二条私聊',
        sendTime: 1796911100n,
        fileName: '',
        msgSeq: 2n,
      },
    ],
    timedOut: false,
  });
  const bareQqSearch = (await searchMessages.run(
    searchMessages.input.parse({ keyword: '私聊', scope: 'all', convs: ['123456'], limit: 1 }),
  )) as { nextBefore: string; hits: Array<Record<string, unknown>> };
  expect(extraMocks.searchInBuddyWithBudget).toHaveBeenCalledTimes(1);
  expect(extraMocks.searchGroupWithBudget).not.toHaveBeenCalled();
  expect(bareQqSearch.nextBefore).toBe('s1:1796911200:-1');
  expect(bareQqSearch.hits).toHaveLength(1);

  extraMocks.searchBuddyWithBudget.mockResolvedValueOnce({
    hits: [
      {
        msgId: 2001n,
        chatType: 1,
        targetUid: 'u_peer',
        senderUid: 'u_peer',
        content: '这是一段很长的消息里面只有最后才勉强顺带提了一下技术两个字而已',
        sendTime: 1796911999n,
        fileName: '',
        msgSeq: 10n,
      },
    ],
    timedOut: false,
  });
  extraMocks.searchGroupWithBudget.mockResolvedValueOnce({
    hits: [
      {
        msgId: 2002n,
        chatType: 2,
        targetUid: '938162139',
        senderUid: 'u_self',
        content: '技术',
        sendTime: 1796911000n,
        fileName: '',
        msgSeq: 11n,
      },
    ],
    timedOut: false,
  });
  const relRes = (await searchMessages.run(
    searchMessages.input.parse({ keyword: '技术', scope: 'all', sort: 'relevance', limit: 5 }),
  )) as { hits: Array<{ msgId: string }> };
  expect(relRes.hits.map((h) => h.msgId)).toEqual(['2002', '2001']);

  const rankGroups = AI_TOOLS.find((item) => item.name === 'rank_my_groups_by_activity')!;
  extraMocks.rankMyGroupsByActivity.mockImplementationOnce(async () => {
    throw new DOMException('timeout', 'TimeoutError');
  });
  const timedOut7 = (await rankGroups.run(rankGroups.input.parse({ days: 7 }))) as {
    range: string;
    timedOut: boolean;
  };
  expect(timedOut7.timedOut).toBe(true);
  expect(timedOut7.range).toMatch(/^最近 7 天/);
});
