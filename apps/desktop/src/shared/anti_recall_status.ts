import type { AntiRecallStatus } from '@weq/service';

type Conversation = {
  kind: keyof NonNullable<AntiRecallStatus['databaseRules']>['byKind'];
  selected: boolean;
};

export type AntiRecallRuntimeState = keyof typeof antiRecallStateLabels;

export function antiRecallRuntimeState(
  status: AntiRecallStatus,
  conversation?: Conversation,
): AntiRecallRuntimeState {
  if (status.offlineSnapshot) return 'static';
  if (status.applying) return 'applying';
  if (status.error) return 'error';

  const rules = conversation
    ? status.databaseRules?.byKind[conversation.kind]
    : status.databaseRules?.state;
  if (!status.enabled || (conversation && !conversation.selected)) {
    if (rules === 'residual' || rules === 'mismatch') return rules;
    return rules === undefined ? 'checking' : 'off';
  }
  if (status.method !== 'weq' && status.method !== 'proxy' && rules === 'residual') return rules;
  if (status.mode === 'selected' && !status.targets.length) return 'no-conversations';
  if (status.method === 'weq') return 'weq';
  if (status.method === 'proxy') return status.proxyConnected ? 'proxy' : 'waiting-proxy';
  return rules === 'none' ? 'missing' : (rules ?? 'checking');
}

export const antiRecallStateLabels = {
  applying: '正在应用保护规则',
  checking: '正在核对数据库规则',
  static: '当前来源为离线快照',
  error: '保护规则应用失败',
  off: '防撤回已关闭',
  installed: '数据库规则已安装',
  missing: '数据库规则尚未安装',
  partial: '部分数据库规则已安装',
  mismatch: '数据库规则与设置不一致',
  residual: '数据库仍有防撤回规则',
  'no-conversations': '尚未选择会话',
  'waiting-proxy': '等待 QQ 连接代理',
  proxy: 'QQ 已连接代理',
  weq: '在 WeQ 中留存',
};

export const antiRecallRestartLabel = '重启 QQ 后应用规则变更';
