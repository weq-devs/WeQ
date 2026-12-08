import { FormSelect } from '../FormSelect';
import { trpc } from '../../trpc/client';
import { SegmentedControl } from '../SegmentedControl';
import { Row, Toggle, QueryError } from './controls';
import { ApiModelRow, ApiReasoningEffortRow } from './ApiModelSelect';
import { IntentTuningPanel } from './IntentTuningPanel';
import { EnhancementPacksLink } from './RecognitionSettingsSection';
import { AiFeatureSettingsLayout } from './AiFeatureSettingsLayout';
import { useAiFeatureSettings } from './useAiFeatureSettings';

export function InteractionProfileSection() {
  const settings = useAiFeatureSettings('互动画像');
  const { active, status, disabled, patch } = settings;
  const local = trpc.bootstrap.getLocalEngine.useQuery(undefined, {
    enabled: active && status.data?.profileEngine === 'local',
    refetchOnWindowFocus: false,
  });
  return (
    <AiFeatureSettingsLayout
      page="interaction-profile"
      imageFeature="profile"
      settings={settings}
      title="互动画像"
      error={status.error}
      retrying={status.isFetching}
      onRetry={() => void status.refetch()}
      basic={
        <>
          <Row
            settingId="profile-enabled"
            desc="统计互动情况，分析好感度、MBTI 倾向与互动风格。"
            control={
              <Toggle
                label="启用互动画像"
                checked={status.data?.profileEnabled ?? false}
                indeterminate={!status.data}
                disabled={disabled}
                onChange={(profileEnabled) => void patch({ profileEnabled })}
              />
            }
          />
          <Row
            settingId="profile-mode"
            label="模式"
            control={
              <SegmentedControl
                label="互动画像模式"
                value={status.data ? (status.data.profileMode ?? 'auto') : null}
                disabled={disabled}
                onChange={(profileMode) => void patch({ profileMode })}
                options={[
                  { value: 'auto', label: '自动' },
                  { value: 'manual', label: '手动' },
                ]}
              />
            }
          />
        </>
      }
      model={
        <>
          <Row
            settingId="profile-engine"
            settingFallback={
              status.data
                ? status.data.profileEngine === 'api'
                  ? 'profile-local-model'
                  : status.data.profileEngine === 'local'
                    ? 'profile-api-model profile-api-effort intent-tuning-profileTemperature intent-tuning-profileModelTopics'
                    : 'profile-api-model profile-api-effort profile-local-model'
                : undefined
            }
            label="运行方式"
            desc={
              status.data?.profileEngine === 'api'
                ? '好感度与情绪走势复用意图感知。会话允许分析时，用意图感知的设置补齐本次采样中的缺项。意图感知设为手动时，手动生成画像才补齐。'
                : undefined
            }
            control={
              <SegmentedControl
                label="互动画像运行方式"
                disabled={disabled}
                value={status.data?.profileEngine ?? null}
                onChange={(profileEngine) => void patch({ profileEngine })}
                options={[
                  { value: 'api', label: 'API 模型' },
                  { value: 'local', label: '本地模型' },
                  { value: 'heuristic', label: '本地统计' },
                ]}
              />
            }
          />
          {status.data?.profileEngine === 'api' ? (
            <>
              <ApiModelRow
                settingId="profile-api-model"
                indent
                label="互动画像 API 模型"
                description="推断 MBTI 倾向、互动风格和话题。"
                value={status.data.profileProviderRef}
                disabled={disabled}
                onChange={(profileProviderRef) => void patch({ profileProviderRef })}
              />
              <ApiReasoningEffortRow
                settingId="profile-api-effort"
                indent
                ariaLabel="互动画像思考强度"
                model={status.data.profileProviderRef}
                effort={status.data.profileReasoningEffort ?? 'off'}
                disabled={disabled}
                onChange={(profileReasoningEffort) => void patch({ profileReasoningEffort })}
              />
            </>
          ) : null}
          {status.data?.profileEngine === 'local' ? (
            <Row
              settingId="profile-local-model"
              indent
              label="本地模型资源"
              desc={local.data?.available === false ? '当前宿主不支持本地画像模型。' : undefined}
              control={
                <FormSelect
                  className="weq-set-input"
                  aria-label="互动画像本地模型资源"
                  value={status.data.profileLocalModelId ?? 'auto'}
                  disabled={disabled || !local.data?.available || !local.data.models.length}
                  onChange={(event) => {
                    const id = event.target.value;
                    if (id === 'auto' || id === 'laya-multilingual' || id === 'QWeQ-NineBird-v1')
                      void patch({ profileLocalModelId: id });
                  }}
                >
                  {!local.data?.models.some(
                    (model) => model.id === (status.data?.profileLocalModelId ?? 'auto'),
                  ) ? (
                    <option value={status.data.profileLocalModelId ?? 'auto'}>
                      {status.data.profileLocalModelId && status.data.profileLocalModelId !== 'auto'
                        ? status.data.profileLocalModelId
                        : '自动选择'}{' '}
                      · 当前不可用
                    </option>
                  ) : null}
                  {(local.data?.models ?? []).map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.name}
                      {model.downloaded ? ' · 已下载' : ' · 未下载'}
                    </option>
                  ))}
                </FormSelect>
              }
            />
          ) : null}
          {status.data?.profileEngine === 'local' ? (
            <Row label="本地增强资源" indent control={<EnhancementPacksLink />} />
          ) : null}
          {status.data?.profileEngine === 'local' && local.error ? (
            <QueryError
              message={local.error.message}
              retryLabel="重新读取本地模型资源"
              retrying={local.isFetching}
              onRetry={() => void local.refetch()}
            />
          ) : null}
        </>
      }
    >
      {() => <IntentTuningPanel group="profile" />}
    </AiFeatureSettingsLayout>
  );
}
