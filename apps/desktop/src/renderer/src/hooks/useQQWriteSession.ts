import { useEffect, useRef, useState } from 'react';
import { useTabActive } from '../components/RetainedTabs.shared';
import { trpc } from '../trpc/client';
import { useViewState } from '../state/view';
import { publishQQPeerUpdate } from '../lib/qqPeerUpdates';
import { useToastApi, sourceToastPush } from '../components/Toast.shared';
import type { NotificationSource } from '../lib/notificationNavigation';

export interface QQWriteBinding {
  expectedAccountUin: string;
  expectedAccountConfigId: string;
}
export type QQWriteOutcome = { state: 'confirmed' | 'accepted' | 'unconfirmed' | 'unchanged' };
export type QQWriteFeedback = 'all' | 'failure-only';

export function qqWriteOutcomeText(result: QQWriteOutcome): string {
  switch (result.state) {
    case 'confirmed':
    case 'accepted':
      return '正在确认操作完成情况';
    case 'unconfirmed':
      return '暂未确认结果，请在 QQ 中核对后刷新';
    case 'unchanged':
      return '本机记录没有变化，未提交请求';
  }
}

/** 每次操作固定账号及数据源；迟到的结果不更新另一个会话。 */
export function useQQWriteSession(scope: string, passive = false) {
  const notificationToast = useToastApi();
  const active = useTabActive();
  const uin = useViewState((s) => s.openedUin);
  const config = trpc.account.getAccountConfig.useQuery(undefined, {
    enabled: active && Boolean(uin),
    refetchOnMount: passive ? false : 'always',
    staleTime: passive ? 30_000 : 0,
  });
  const access = trpc.account.getGroupAlbumAccessState.useQuery(undefined, {
    enabled: active && Boolean(uin),
    refetchOnMount: passive ? false : 'always',
    staleTime: passive ? 30_000 : 0,
    refetchInterval: active && !passive ? 5000 : false,
  });
  const binding: QQWriteBinding | null =
    config.data?.uin === uin && config.data?.configId
      ? { expectedAccountUin: uin, expectedAccountConfigId: config.data.configId }
      : null;
  const key = `${binding?.expectedAccountUin}:${binding?.expectedAccountConfigId}:${scope}`;
  const latest = useRef(key);
  latest.current = key;
  const mounted = useRef(true);
  const running = useRef(false);
  const operation = useRef(0);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const state = access.data;
  const available = Boolean(
    active &&
      binding &&
      state?.qqOnline &&
      state.attachEnabled &&
      state.hasA2 &&
      state.hasD2 &&
      state.hasD2Key &&
      state.hasGuid &&
      state.ssoReady &&
      state.source?.expectedAccountUin === binding.expectedAccountUin &&
      state.source.expectedAccountConfigId === binding.expectedAccountConfigId,
  );
  const availabilityPending = config.isInitialLoading || access.isInitialLoading;
  const utils = trpc.useUtils();

  async function run(
    action: (binding: QQWriteBinding) => Promise<QQWriteOutcome>,
    refresh?: () => Promise<unknown>,
    options?: {
      /** 已有原位反馈的操作只在失败或未确认时显示横幅，不影响读回与刷新。 */
      feedback?: QQWriteFeedback;
      refreshCaches?: boolean;
      backgroundRefresh?: boolean;
      groupCode?: string;
      profileUid?: string;
      memberUid?: string;
      readback?: () => Promise<boolean>;
      /** 回执决定成功提示时延后横幅，返回 null 表示本次无需成功提示。 */
      readbackSuccessText?: string | (() => string | null);
      /** 有读回要求的开关不能在未同步时进入已提交锁定态。 */
      requireReadback?: boolean;
      source?: NotificationSource;
    },
  ): Promise<boolean> {
    if (
      !binding ||
      !available ||
      running.current ||
      latest.current !== key ||
      useViewState.getState().openedUin !== binding.expectedAccountUin
    )
      return false;
    const captured = key;
    const capturedOperation = ++operation.current;
    running.current = true;
    setBusy(true);
    const current = () =>
      mounted.current &&
      latest.current === captured &&
      useViewState.getState().openedUin === binding.expectedAccountUin;
    const toast = options?.source
      ? { ...notificationToast, push: sourceToastPush(options.source) }
      : notificationToast;
    let toastId: number | undefined;
    const finish = (title: string, tone: 'success' | 'warning' | 'error' | 'info') => {
      if (options?.feedback === 'failure-only' && (tone === 'success' || tone === 'info')) return;
      const durationKind = tone === 'success' || tone === 'info' ? 'success' : 'failure';
      if (toastId === undefined) toastId = toast.push({ title, tone, durationKind });
      else toast.update(toastId, { title, tone, durationKind, loading: false });
    };
    const successText = options?.readbackSuccessText;
    if (
      options?.refreshCaches !== false &&
      options?.feedback !== 'failure-only' &&
      typeof successText !== 'function'
    )
      toastId = toast.push({ title: '正在确认操作完成情况', loading: true, ttl: 0 });
    try {
      const outcome = await action(binding);
      if (!current()) {
        if (toastId !== undefined) finish('已停止确认：操作对象已切换，请稍后重新读取', 'warning');
        return false;
      }
      if (outcome.state === 'unchanged') {
        finish(qqWriteOutcomeText(outcome), 'info');
        return true;
      }
      // 输入状态等瞬时操作不产生持久化状态，也不弹出确认横幅。
      if (options?.refreshCaches === false) return current() && !options.requireReadback;
      let readbackMatched = false;
      // 刷新失败与远端操作失败分开，不能诱导用户重发已经成功的写请求。
      const refreshAfterWrite = async () => {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        let expired = false;
        const valid = () => !expired && current() && operation.current === capturedOperation;
        try {
          const confirm = async () => {
            if (!options?.readback) return (await refresh?.()) === true;
            // 普通读取核对目标值，不要求写接口返回确认回执，也不重发写请求。
            for (const delay of [0, 350, 1000, 2500]) {
              if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
              if (!valid()) return false;
              try {
                if (await options.readback()) return valid();
              } catch {
                // 单次读取失败仍继续核对，最终统一反馈超时。
              }
            }
            return false;
          };
          readbackMatched = await Promise.race([
            confirm().catch(() => false),
            new Promise<false>((resolve) => {
              timeout = setTimeout(() => {
                expired = true;
                resolve(false);
              }, 15000);
            }),
          ]);
          clearTimeout(timeout);
          if (!current() || operation.current !== capturedOperation) {
            finish('已停止确认：操作对象已切换，请稍后重新读取', 'warning');
            return;
          }
          if (readbackMatched) {
            const title = typeof successText === 'function' ? successText() : successText;
            if (title !== null) finish(title ?? '操作已完成', 'success');
          } else {
            finish(
              expired
                ? '确认超时，请稍后重新读取操作结果'
                : qqWriteOutcomeText({ state: 'unconfirmed' }),
              'warning',
            );
          }
          if (options?.profileUid)
            await publishQQPeerUpdate({
              binding,
              target: { kind: 'profile', uid: options.profileUid },
            });
          const groupCode = options?.groupCode;
          const memberUid = options?.memberUid;
          if (groupCode && memberUid)
            await publishQQPeerUpdate({
              binding,
              target: { kind: 'member', groupCode, uid: memberUid },
            });
          await Promise.all([
            options?.readback ? refresh?.() : undefined,
            ...(groupCode && memberUid
              ? []
              : [
                  utils.account.listRecentContacts.invalidate(),
                  utils.account.listTopContacts.invalidate(),
                  utils.account.listBuddies.invalidate(),
                  utils.account.getSelfProfile.invalidate(),
                  utils.account.getOnlineStatus.invalidate(),
                  utils.account.getProfile.invalidate(),
                  utils.account.getProfilesByUids.invalidate(),
                  utils.account.listAllGroups.invalidate(),
                ]),
            utils.account.getGroupDetail.invalidate(groupCode ? { groupCode } : undefined),
            ...(groupCode
              ? [
                  utils.account.listGroupMembers.invalidate({ groupCode }),
                  utils.account.listGroupMembersByLevel.invalidate({ groupCode }),
                  utils.account.getGroupMembersByUids.invalidate({ groupCode }),
                  utils.account.getGroupMembersByUins.invalidate({ groupCode }),
                  utils.account.searchGroupMembers.invalidate({ groupCode }),
                ]
              : []),
          ]);
        } catch {
          // 确认完成后的缓存刷新失败不改变已报告的结果。
        } finally {
          expired = true;
          if (timeout) clearTimeout(timeout);
        }
      };
      if (options?.backgroundRefresh && !options.requireReadback) void refreshAfterWrite();
      else await refreshAfterWrite();
      return current() && (!options?.requireReadback || readbackMatched);
    } catch (error) {
      if (current()) finish(error instanceof Error ? error.message : String(error), 'error');
      else if (toastId !== undefined)
        finish('已停止确认：操作对象已切换，请稍后重新读取', 'warning');
      return false;
    } finally {
      running.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return {
    binding,
    available,
    availabilityPending,
    busy,
    run,
    result: null as { text: string; error: boolean } | null,
  };
}
