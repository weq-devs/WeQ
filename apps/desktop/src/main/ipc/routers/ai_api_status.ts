import { validateProviderConfig, type AgentLabProviderConfig } from '@weq/agentlab';
import type { AppSettings } from '@weq/service';
import { normalizeSharedIntentPreferences } from '@weq/service/shared-preferences';
import { requireBootstrap } from '../../context/app_context';

const missingChatApi = '尚未配置 API，请在「设置 → AI → API 配置」添加聊天模型';

function chatApiBlockedReason(providers: AgentLabProviderConfig[]): string | null {
  const configured = providers.some((provider) => {
    try {
      validateProviderConfig(provider);
      return provider.models.some(
        (model) => model.id.trim() && model.capabilities?.includes('chat') !== false,
      );
    } catch {
      return false;
    }
  });
  return configured ? null : missingChatApi;
}

export function aiApiStatus(settings: AppSettings) {
  const blockedReason = chatApiBlockedReason(settings.agentLab.providers);
  if (!blockedReason) return { blockedReason, pending: false };
  const { enabled, suggestionsEnabled, profileEnabled } = normalizeSharedIntentPreferences(
    settings.sharedPreferences.intent,
  );
  return {
    blockedReason,
    pending: enabled || suggestionsEnabled || profileEnabled,
  };
}

export function requireChatApi(): void {
  const reason = chatApiBlockedReason(
    requireBootstrap().userConfig.getSetting('agentLab').providers,
  );
  if (reason) throw new Error(reason);
}
