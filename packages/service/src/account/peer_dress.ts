/**
 * PeerDressService — 他人的个性装扮（毫秒级 SSO 查询）。
 *
 * 只有一条链路：`GetUserDressUsing`
 * （`trpc.qqva.qc_userinfo_server.QcUserinfoServer.SsoGetUserOrFriendUsing`），
 * 按目标 uin 找服务端解析过的真实装扮。与好友装扮 SSR 页相比：
 *  - 快得多（毫秒级 vs 数秒），且不需要 vip.qq.com 的 p_skey；
 *  - 只回名片 / 浮屏 / 来电 / 戳一戳等服务端会解析的类别；
 *    **气泡 / 字体 / 头像恒为默认款**，协议层已经剔除（见 `GetUserDressUsing`）；
 *  - 不回名片沉浸视频、头像、SVIP 标记 —— 视频由渲染侧按 itemId 猜测。
 *
 * 与 {@link PeerStatsService} 同构：attach 发生在账号 bootstrap，这里只负责在已 attach
 * 的在线 pid 上发包，失败（QQ 离线 / 风控）原样上抛，由 router 决定是否回退 SSR。
 */
import type { NtHelperBinding } from '@weq/native';
import { GetUserDressUsing, type UserDressUsingResult } from '@weqbot/protocol';

export class PeerDressService {
  constructor(
    private readonly nt: Pick<NtHelperBinding, 'sendPacket'>,
    private readonly resolvePid: () => number,
  ) {}

  /** 查目标 QQ 号正在使用的装扮（已剔除气泡 / 字体 / 头像）。 */
  async getUsingDress(uin: string): Promise<UserDressUsingResult> {
    const pid = this.resolvePid();
    const result = await GetUserDressUsing.invoke(this.nt, pid, { targetUin: Number(uin) });
    if (this.resolvePid() !== pid) throw new Error('QQ 进程已切换，请重新读取资料');
    return result;
  }
}
