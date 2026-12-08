// @vitest-environment node
import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';
import { accountRouter } from '../src/main/ipc/routers/account';
const rpc = vi.hoisted(() => ({
  uin: '10001',
  configId: 'source-a',
  qqOnline: false,
  read: vi.fn(),
  preview: vi.fn(),
  detail: vi.fn(),
  userGroups: vi.fn(),
  profiles: vi.fn(),
  member: vi.fn(),
  identity: vi.fn(),
  setAdmin: vi.fn(),
  syncMemberRoles: vi.fn(),
}));
vi.mock('../src/main/context/app_context', () => {
  const services = {
    accountConfig: {
      getRecord: () => ({
        configId: rpc.configId,
        uin: rpc.uin,
        qqOnline: rpc.qqOnline,
        qqPid: 42,
      }),
    },
    groupInfo: {
      getExtendedProfile: rpc.read,
      getMemberPreview: rpc.preview,
      getGroupDetail: rpc.detail,
      listUserGroups: rpc.userGroups,
      getMemberInfo: rpc.member,
      syncMemberRoles: rpc.syncMemberRoles,
    },
    groupModeration: { setAdmin: rpc.setAdmin },
    profile: { profilesByUids: rpc.profiles, getIdentity: rpc.identity },
  };
  const bootstrap = () => ({
    ocrModels: { listByKind: () => [] },
    userConfig: {
      getSettings: () => ({ autoAttachQq: true, ocr: { prefilterEnabled: false } }),
      getLocalModelId: () => null,
    },
  });
  return {
    accountEventBus: new EventEmitter(),
    getAppContext: () => ({
      account: { context: { uin: rpc.uin } },
      services,
      bootstrap: bootstrap(),
      platform: null,
    }),
    requireBootstrap: bootstrap,
  };
});
const input = { expectedAccountUin: '10001', expectedAccountConfigId: 'source-a', groupId: 123 };
beforeEach(() => {
  vi.clearAllMocks();
  rpc.setAdmin.mockReset();
  rpc.syncMemberRoles.mockReset();
  rpc.uin = '10001';
  rpc.configId = 'source-a';
  rpc.qqOnline = false;
  rpc.read.mockResolvedValue({
    groupId: 123,
    profile: null,
    updatedAt: null,
    source: 'empty',
    error: null,
  });
});

it.each(['OIDB error 120101004: quota reached', 'ERR_ADMIN_NUM_LIMIT'])(
  '管理员满额后用新读回的在线名单统计人数：%s',
  async (message) => {
    rpc.qqOnline = true;
    rpc.setAdmin.mockRejectedValueOnce(new Error(message));
    rpc.syncMemberRoles.mockResolvedValueOnce([
      { permission: 1 }, // 群主
      { permission: 2 },
      { permission: 2 },
      { permission: 0 },
    ]);
    await expect(
      accountRouter.createCaller({}).setGroupAdmin({ ...input, targetUid: 'u_peer', enable: true }),
    ).resolves.toEqual({ ok: false, adminCount: 2 });
    expect(rpc.setAdmin).toHaveBeenCalledOnce();
    expect(rpc.syncMemberRoles).toHaveBeenCalledOnce();
    expect(rpc.syncMemberRoles).toHaveBeenCalledWith(input.groupId, true);
  },
);

it('满额后名单读取失败仍返回满额结果，其他 QQ 错误继续抛出', async () => {
  rpc.qqOnline = true;
  const api = accountRouter.createCaller({});
  const target = { ...input, targetUid: 'u_peer', enable: true };
  rpc.setAdmin.mockRejectedValueOnce(new Error('OIDB error 120101004: ERR_ADMIN_NUM_LIMIT'));
  rpc.syncMemberRoles.mockRejectedValueOnce(new Error('名单读取失败'));
  await expect(api.setGroupAdmin(target)).resolves.toEqual({ ok: false, adminCount: null });

  rpc.setAdmin.mockRejectedValueOnce(new Error('OIDB error 1201010040: other'));
  await expect(api.setGroupAdmin(target)).rejects.toThrow('OIDB error 1201010040');
  expect(rpc.syncMemberRoles).toHaveBeenCalledTimes(1);
});
it('默认仅查询缓存，刷新选项显式转交服务', async () => {
  const api = accountRouter.createCaller({});
  await api.getGroupExtendedProfile(input);
  expect(rpc.read).toHaveBeenLastCalledWith(123, false, false);
  await api.getGroupExtendedProfile({ ...input, refresh: true, force: true });
  expect(rpc.read).toHaveBeenLastCalledWith(123, true, true);
});
it('标签设置者只读取指定成员，保留绑定并转交离线资料读取', async () => {
  const member = { uid: 'u_peer', uin: 10002n, card: '群名片', nick: '昵称' };
  rpc.member.mockResolvedValueOnce(member);
  rpc.identity.mockResolvedValueOnce({ uid: 'u_peer', nick: '昵称' });
  const target = {
    expectedAccountUin: '10001',
    expectedAccountConfigId: 'source-a',
    groupCode: '12345',
    uid: 'u_peer',
    online: false,
  };
  const api = accountRouter.createCaller({});
  expect(await api.getGroupLabelSetter(target)).toEqual({ uid: 'u_peer', nick: '昵称' });
  expect(rpc.member).toHaveBeenLastCalledWith(12345n, 'u_peer');
  expect(rpc.identity).toHaveBeenLastCalledWith('u_peer', { online: false, member });
  await expect(
    api.getGroupLabelSetter({ groupCode: '12345', uid: 'u_peer', online: false } as never),
  ).rejects.toThrow();
  rpc.identity.mockImplementationOnce(async () => {
    rpc.configId = 'source-b';
    return { uid: 'u_peer' };
  });
  await expect(api.getGroupLabelSetter(target)).rejects.toThrow('数据源已切换');
});
it('拒绝缺来源、旧账号、同号旧数据源及非法群号', async () => {
  const api = accountRouter.createCaller({});
  await expect(api.getGroupExtendedProfile({ groupId: 123 } as never)).rejects.toThrow();
  await expect(
    api.getGroupExtendedProfile({ ...input, expectedAccountUin: '10002' }),
  ).rejects.toThrow('账号已切换');
  rpc.configId = 'source-b';
  await expect(api.getGroupExtendedProfile(input)).rejects.toThrow('数据源已切换');
  await expect(api.getGroupExtendedProfile({ ...input, groupId: 0 })).rejects.toThrow();
  expect(rpc.read).not.toHaveBeenCalled();
});
it('换数据源后迟到结果不返回；错群结果不返回', async () => {
  rpc.read.mockImplementationOnce(async () => {
    rpc.configId = 'source-b';
    return { groupId: 123 };
  });
  await expect(accountRouter.createCaller({}).getGroupExtendedProfile(input)).rejects.toThrow(
    '数据源已切换',
  );
  rpc.configId = 'source-a';
  rpc.read.mockResolvedValue({ groupId: 124 });
  await expect(accountRouter.createCaller({}).getGroupExtendedProfile(input)).rejects.toThrow(
    '不一致',
  );
});
it('成员预览要求当前账号与数据源，离线交由局部缓存读取', async () => {
  rpc.preview.mockResolvedValue({ members: [], source: 'local', partial: true, error: null });
  const api = accountRouter.createCaller({});
  const target = {
    expectedAccountUin: input.expectedAccountUin,
    expectedAccountConfigId: input.expectedAccountConfigId,
    groupCode: '12345',
  };
  expect(await api.groupMemberPreview(target)).toEqual({
    members: [],
    source: 'local',
    partial: true,
    error: null,
  });
  expect(rpc.preview).toHaveBeenLastCalledWith('12345', false);
  rpc.preview.mockResolvedValueOnce({
    members: [
      {
        groupCode: 12345n,
        uid: 'u_peer',
        uin: 10002n,
        card: '',
        nick: '',
        joinTime: 0,
        lastSpeakTime: 0,
        muteUntil: 0,
        adminFlag: 0,
        memberFlag: 0,
        titleDisplay: null,
        customTitle: '',
        memberLevel: 1,
      },
    ],
    source: 'local',
    partial: false,
    error: null,
  });
  rpc.profiles.mockResolvedValueOnce([{ uid: 'u_peer', remark: '好友备注', nick: '资料昵称' }]);
  const enriched = await api.groupMemberPreview(target);
  expect(enriched.members[0]).toMatchObject({
    uid: 'u_peer',
    remark: '好友备注',
    nick: '资料昵称',
  });
  rpc.configId = 'source-b';
  await expect(api.groupMemberPreview(target)).rejects.toThrow('数据源已切换');
  expect(rpc.preview).toHaveBeenCalledTimes(2);
});
it('成员预览不接收读取过程中切换数据源后的响应', async () => {
  rpc.preview.mockImplementation(async () => {
    rpc.configId = 'source-b';
    return { members: [], source: 'local', partial: true, error: null };
  });
  await expect(
    accountRouter.createCaller({}).groupMemberPreview({
      expectedAccountUin: '10001',
      expectedAccountConfigId: 'source-a',
      groupCode: '12345',
    }),
  ).rejects.toThrow('数据源已切换');
});
it('基础群资料兼容旧调用，同时拒绝来源不匹配和迟到结果', async () => {
  rpc.detail.mockResolvedValue(null);
  const api = accountRouter.createCaller({});
  expect(await api.getGroupDetail({ groupCode: '12345' })).toBeNull();
  await expect(
    api.getGroupDetail({
      expectedAccountUin: '10002',
      expectedAccountConfigId: 'source-a',
      groupCode: '12345',
    }),
  ).rejects.toThrow('账号已切换');
  rpc.detail.mockImplementationOnce(async () => {
    rpc.configId = 'source-b';
    return null;
  });
  await expect(
    api.getGroupDetail({
      expectedAccountUin: '10001',
      expectedAccountConfigId: 'source-a',
      groupCode: '12345',
    }),
  ).rejects.toThrow('数据源已切换');
});
it('联系人所在群支持全量读取和旧分页，仍校验账号及数据源', async () => {
  rpc.userGroups.mockResolvedValue([]);
  const api = accountRouter.createCaller({});
  await expect(api.listUserGroups({ uid: 'u_fixture' })).resolves.toEqual([]);
  expect(rpc.userGroups).toHaveBeenLastCalledWith('u_fixture', 100, 0);
  await api.listUserGroups({ ...input, uid: 'u_fixture', limit: 100, offset: 100 });
  expect(rpc.userGroups).toHaveBeenLastCalledWith('u_fixture', 100, 100);
  await api.listUserGroups({ ...input, uid: 'u_fixture', limit: 'all' });
  expect(rpc.userGroups).toHaveBeenLastCalledWith('u_fixture', 'all', 0);
  await expect(
    api.listUserGroups({ ...input, expectedAccountUin: '10002', uid: 'u_fixture' }),
  ).rejects.toThrow('账号已切换');
  rpc.userGroups.mockImplementationOnce(async () => {
    rpc.configId = 'source-b';
    return [];
  });
  await expect(api.listUserGroups({ ...input, uid: 'u_fixture', limit: 'all' })).rejects.toThrow(
    '数据源已切换',
  );
});
it('群名片批量资料读取兼容旧调用，拒绝旧数据源及切换后的迟到响应', async () => {
  const api = accountRouter.createCaller({});
  rpc.profiles.mockResolvedValue([]);
  await expect(api.getProfilesByUids({ uids: ['u_fixture'] })).resolves.toEqual([]);
  await expect(
    api.getProfilesByUids({
      ...input,
      expectedAccountConfigId: 'source-b',
      uids: ['u_fixture'],
    }),
  ).rejects.toThrow('数据源已切换');
  expect(rpc.profiles).toHaveBeenCalledTimes(1);
  rpc.profiles.mockImplementationOnce(async () => {
    rpc.configId = 'source-b';
    return [];
  });
  await expect(api.getProfilesByUids({ ...input, uids: ['u_fixture'] })).rejects.toThrow(
    '数据源已切换',
  );
});
