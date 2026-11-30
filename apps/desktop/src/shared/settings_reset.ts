export * from '@weq/service/settings-catalog/reset';

export interface LogPrunePreview {
  expiredFiles: number;
  capacityFiles: number;
  confirmation: string;
}

export interface RecallResetOffer {
  source: string;
  label: string;
  confirmation: string | null;
}

export const RECALL_TRIGGER_RESET_ITEM = 'recall-scope:triggers';

export function isLogPolicyResetItem(id: string): boolean {
  return id === 'logs:logRetentionDays' || id === 'logs:logCapacityMiB';
}
