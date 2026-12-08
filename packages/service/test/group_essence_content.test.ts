import { expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import { GroupInfoService } from '../src/account/group_info';

it('联网精华读取失败必须可区分于成功空列表，不能伪装已取消', async () => {
  const svc = new GroupInfoService({} as unknown as AccountSession);
  await expect(svc.getEssenceMessagesWithContent('123')).rejects.toThrow();
  const getGroupEssence = vi.fn().mockRejectedValue(new Error('合成读取失败'));
  svc.setWebQueryService({ getGroupEssence });
  await expect(svc.getEssenceMessagesWithContent('123')).rejects.toThrow('合成读取失败');
  getGroupEssence.mockResolvedValue([]);
  await expect(svc.getEssenceMessagesWithContent('123')).resolves.toEqual([]);
});

it('保留已验证分页的完整标记，旧数组接口仍返回相同消息数组', async () => {
  const svc = new GroupInfoService({} as unknown as AccountSession);
  const getGroupEssencePage = vi.fn().mockResolvedValue({ messages: [], complete: true });
  svc.setWebQueryService({ getGroupEssence: vi.fn(), getGroupEssencePage });
  await expect(svc.getEssencePageWithContent('123')).resolves.toEqual({
    messages: [],
    complete: true,
  });
  await expect(svc.getEssenceMessagesWithContent('123')).resolves.toEqual([]);
  getGroupEssencePage.mockRejectedValue(new Error('合成分页失败'));
  await expect(svc.getEssenceMessagesWithContent('123')).rejects.toThrow('合成分页失败');
});

it('聊天只取精华序号时不展开正文，保留完整页证据和已设精华的顺序', async () => {
  const svc = new GroupInfoService({} as unknown as AccountSession);
  const readBody = vi.fn(() => [{ msg_type: 1, text: '合成精华正文' }]);
  svc.setWebQueryService({
    getGroupEssence: vi.fn(),
    getGroupEssencePage: vi.fn().mockResolvedValue({
      complete: true,
      messages: [
        {
          msg_seq: 42,
          get msg_content() {
            return readBody();
          },
        },
        { msg_seq: 17, msg_content: [] },
      ],
    }),
  });
  await expect(svc.getEssencePageSequences('123')).resolves.toEqual({
    complete: true,
    sequences: ['42', '17'],
  });
  expect(readBody).not.toHaveBeenCalled();
  const page = await svc.getEssencePageWithContent('123');
  expect(page.messages[0]?.content).toMatchObject([{ type: 1, text: '合成精华正文' }]);
  expect(readBody).toHaveBeenCalledOnce();
});

it('本地与在线群精华按群名片 → 好友备注 → 昵称解析发送者与设置者', async () => {
  const session = {
    groupEssence: {
      listEssence: vi.fn().mockResolvedValue([
        {
          groupCode: 123n,
          msgSeq: 1,
          msgRandom: 10,
          senderUin: 10001n,
          senderNick: '原始发送者',
          setStatus: 1,
          operatorUin: 10002n,
          operatorNick: '原始设置者',
          timestamp: 1_700_000_000,
        },
      ]),
    },
    groupMembers: {
      getMembersByUins: vi.fn().mockResolvedValue([
        { uid: 'u_card', uin: 10001n, card: '群名片', nick: '群昵称' },
        { uid: 'u_remark', uin: 10002n, card: '', nick: '管理昵称' },
      ]),
    },
    profileInfo: {
      profilesByUids: vi.fn().mockResolvedValue([
        { uid: 'u_card', uin: 10001n, nick: '全局昵称', remark: '发送者备注' },
        { uid: 'u_remark', uin: 10002n, nick: '管理全局昵称', remark: '管理备注' },
      ]),
    },
  } as unknown as AccountSession;
  const svc = new GroupInfoService(session);
  const local = await svc.getEssenceMessages(123n);
  expect(local[0]).toMatchObject({ senderNick: '群名片', operatorNick: '管理备注' });

  svc.setWebQueryService({
    getGroupEssence: vi.fn(),
    getGroupEssencePage: vi.fn().mockResolvedValue({
      complete: true,
      messages: [
        {
          msg_seq: 1,
          msg_random: 10,
          sender_uin: '10001',
          sender_nick: '在线原始名',
          sender_time: 1_700_000_000,
          add_digest_uin: '10002',
          add_digest_nick: '在线管理名',
          add_digest_time: 1_700_000_010,
          msg_content: [],
          can_be_removed: true,
        },
      ],
    }),
  });
  const online = await svc.getEssencePageWithContent('123');
  expect(online.messages[0]).toMatchObject({ senderNick: '群名片', operatorNick: '管理备注' });
});
