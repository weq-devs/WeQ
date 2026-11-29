import { FormSelect } from '../FormSelect';
import type { AgentLabModelSelection } from '@weq/agentlab/model-selection';
import { isDefaultModelSelection, modelSelectionKey } from '@weq/agentlab/model-selection';
import { trpc } from '../../trpc/client';
import { useTabActive } from '../RetainedTabs.shared';
import { providerDisplayLabels } from '../../lib/providerDisplayLabels';
import { Row, QueryError } from './controls';
import { DEFAULT_API_MODEL_LABELS, useDefaultApiModel } from './useDefaultApiModel';

/** AI 功能页的相同模型项目保持相同位置、文案与对应能力的默认模型选项。 */
export function ApiModelRow({
  settingId,
  lastError,
  indent,
  description = '使用所选服务商与模型处理消息文本。',
  ...props
}: {
  settingId: string;
  lastError?: string | null;
  value: AgentLabModelSelection | null;
  onChange: (value: AgentLabModelSelection | null) => void;
  label: string;
  disabled?: boolean;
  indent?: boolean;
  description?: string;
}) {
  return (
    <Row
      settingId={settingId}
      indent={indent}
      label="服务商与模型"
      desc={`${description}${lastError ? ` 最近调用失败：${lastError}` : ''}`}
      control={<ApiModelSelect {...props} allowDefault />}
    />
  );
}

export function ApiModelSelect({
  value,
  onChange,
  label,
  disabled = false,
  capability = 'chat',
  emptyLabel = '未选择',
  required = false,
  allowDefault = true,
  allowEmpty = false,
}: {
  value: AgentLabModelSelection | null;
  onChange: (value: AgentLabModelSelection | null) => void;
  label: string;
  disabled?: boolean;
  capability?: 'chat' | 'embedding' | 'vision';
  emptyLabel?: string;
  required?: boolean;
  allowDefault?: boolean;
  allowEmpty?: boolean;
}) {
  const active = useTabActive();
  const providers = trpc.bootstrap.listAgentLabProviders.useQuery(undefined, {
    enabled: active,
    refetchOnWindowFocus: false,
  });
  const defaultModel = useDefaultApiModel(capability, allowDefault);
  const defaultModelLabel = DEFAULT_API_MODEL_LABELS[capability];
  const groups = (providers.data ?? [])
    .map((provider) => ({
      ...provider,
      models: provider.models.filter((model) => model.capabilities?.includes(capability) !== false),
    }))
    .filter((provider) => provider.models.length > 0);
  const key = modelSelectionKey;
  const groupLabels = providerDisplayLabels(providers.data ?? []);
  const options = groups.flatMap((provider) =>
    provider.models.map((model) => ({ providerId: provider.id, model: model.id })),
  );
  const inherited = isDefaultModelSelection(value) || (!value && allowDefault && !allowEmpty);
  const missing = value && !inherited && !options.some((option) => key(option) === key(value));
  const defaultRef = defaultModel.data?.ref;
  const defaultLabel = defaultModel.error
    ? '读取失败'
    : !defaultModel.data
      ? '读取中'
      : !defaultRef
        ? '未配置'
        : `${defaultRef.model}${defaultModel.data?.available && options.some((option) => key(option) === key(defaultRef)) ? '' : '（不可用）'}`;
  const defaultOptionLabel = `默认（当前：${defaultLabel}）`;
  return (
    <div className="weq-api-model-field">
      <FormSelect
        className="weq-set-input"
        aria-label={label}
        title={
          inherited
            ? defaultOptionLabel
            : value && !isDefaultModelSelection(value)
              ? value.model
              : emptyLabel
        }
        value={inherited ? key({ useDefault: true }) : key(value)}
        disabled={disabled || providers.isLoading}
        onChange={(event) =>
          onChange(
            allowDefault && event.target.value === key({ useDefault: true })
              ? { useDefault: true }
              : (options.find((option) => key(option) === event.target.value) ?? null),
          )
        }
      >
        {!allowDefault || allowEmpty ? (
          <option value="" data-placeholder={!allowEmpty || undefined} disabled={required}>
            {emptyLabel}
          </option>
        ) : null}
        {allowDefault || inherited ? (
          <option value={key({ useDefault: true })}>{defaultOptionLabel}</option>
        ) : null}
        {missing && value ? (
          <option value={key(value)}>
            {providers.isLoading || providers.error ? '已保存' : '已保存但不可用'}：
            {value.providerId} · {value.model}
          </option>
        ) : null}
        {groups.map((provider) => (
          <optgroup key={provider.id} label={groupLabels.get(provider.id)}>
            {provider.models.map((model) => (
              <option key={model.id} value={key({ providerId: provider.id, model: model.id })}>
                {model.label || model.id}
                {groups.length > 1 ? ` · ${groupLabels.get(provider.id)}` : ''}
              </option>
            ))}
          </optgroup>
        ))}
      </FormSelect>
      {providers.error ? (
        <QueryError
          message={`模型列表读取失败：${providers.error.message}`}
          retryLabel="重新读取模型列表"
          retrying={providers.isFetching}
          onRetry={() => void providers.refetch()}
        />
      ) : null}
      {allowDefault && defaultModel.error ? (
        <QueryError
          message={`${defaultModelLabel}读取失败：${defaultModel.error.message}`}
          retryLabel={`重新读取${defaultModelLabel}`}
          retrying={defaultModel.isFetching}
          onRetry={() => void defaultModel.refetch()}
        />
      ) : null}
    </div>
  );
}
