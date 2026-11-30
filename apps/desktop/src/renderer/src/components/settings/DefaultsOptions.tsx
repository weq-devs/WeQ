import type { WeqDefaultsChoice, WeqDefaultsGroup } from '@weq/service';
import { Row, Toggle } from './controls';
import { DEFAULTS_DESCRIPTION } from './DefaultsOptions.shared';
import type { LogPrunePreview, RecallResetOffer } from '../../../../shared/settings_reset';
import { clientSurface } from '../../lib/clientSurface';

export interface DefaultsInfo {
  access: 'desktop' | 'remote' | 'none';
  logPrune: LogPrunePreview | null;
  recallTriggers?: RecallResetOffer[];
}

export function DefaultsOptions({
  info,
  choice,
  onChange,
  disabled,
}: {
  info: DefaultsInfo;
  choice: WeqDefaultsChoice;
  onChange: (choice: WeqDefaultsChoice) => void;
  disabled: boolean;
}) {
  const groups = choice.groups ?? [];
  const desktop = info.access === 'desktop';
  const standalone = clientSurface() === 'standalone-web';
  const row = (id: WeqDefaultsGroup, label: string, desc: string, unavailable = false) => (
    <Row
      label={label}
      desc={desc}
      control={
        <Toggle
          label={label}
          checked={groups.includes(id)}
          disabled={disabled || unavailable}
          onChange={(checked) =>
            onChange({ groups: checked ? [...groups, id] : groups.filter((item) => item !== id) })
          }
        />
      }
    />
  );
  return (
    <div className="weq-defaults-options">
      <p>{DEFAULTS_DESCRIPTION}</p>
      <fieldset disabled={disabled}>
        <div className="weq-defaults-toggles">
          {row(
            'startup',
            '恢复本机启动与保存设置',
            desktop
              ? '恢复开机自启、窗口行为、默认导出目录和通话录音位置。不移动已有文件。'
              : standalone
                ? '取消默认进入账号，恢复默认导出目录和通话录音位置。不移动已有文件。'
                : '恢复窗口行为、默认导出目录和通话录音位置。系统登录自启仅在桌面端重置。',
          )}
          {row(
            'accountPreferences',
            '恢复账号与会话偏好',
            '恢复 QQ 能力档位、重点消息提醒范围和防撤回设置。不改变 QQ 会话免打扰或群消息接收方式。',
          )}
          {row('api', '清除 API 配置', '清除模型与语音服务商、接口地址和 API Key。')}
          {row(
            'services',
            '恢复服务设置',
            '恢复 MCP、OneBot、SSE 和公众号本地推送的启停与端口，清除其自定义连接和令牌。',
          )}
          {!standalone &&
            row(
              'access',
              '恢复浏览器与手机访问设置',
              desktop ? '关闭浏览器和手机访问，恢复连接方式并解除手机配对。' : '请在桌面端操作。',
              !desktop,
            )}
          {!standalone &&
            row(
              'accountList',
              '清空 WeQ 账号列表',
              desktop
                ? '移除已保存的账号和备份入口，需重新添加。不删除 QQ 原始数据或聊天记录。'
                : '请在桌面端操作。',
              !desktop,
            )}
        </div>
      </fieldset>
    </div>
  );
}
