import type { ExportTask, FlashDownloadBatch, RoamingJobStatus } from '@weq/service';
import type { BackgroundTask } from './background_task';

export interface TaskArchiveEntry {
  result: string;
  archivedAt?: number;
  seen?: boolean;
  /** 恢复后的本次结果由用户决定何时再次归档。 */
  restored?: boolean;
  delivered?: boolean;
  verified?: boolean;
  deleted?: boolean;
  snapshot?: BackgroundTask;
}

export type TaskArchive = Record<string, TaskArchiveEntry>;
export type TaskArchivePatch = Record<string, TaskArchiveEntry | null>;
export type TaskArchiveVersion = { generation: string; revision: number };
export type TaskArchiveChange = TaskArchiveVersion & { patch?: TaskArchivePatch };
export type TaskArchiveSummaries = TaskArchiveVersion & { entries: TaskArchive };

export function isTaskArchived(entry: TaskArchiveEntry | undefined, result: string) {
  return entry?.result === result && entry.archivedAt !== undefined;
}

type ExportArchiveTask = Pick<ExportTask, 'status' | 'databaseRecovery'> &
  Partial<
    Pick<ExportTask, 'save' | 'resource' | 'databaseRecoveryRecords' | 'generatedResourceReport'>
  > & {
    isFinalizing?: boolean;
    generatedResources?: { missing: number };
  };

export function completeExportResult(task: ExportArchiveTask) {
  return (
    task.status === 'completed' &&
    !task.isFinalizing &&
    !task.databaseRecovery &&
    !task.databaseRecoveryRecords?.length &&
    !task.generatedResources?.missing &&
    !task.resource?.failed &&
    !task.generatedResourceReport?.entries.some(
      (entry) => entry.status === 'missing' || entry.offline?.complete === false,
    )
  );
}

export function exportArchivePolicy(task: ExportArchiveTask) {
  const resource = task.resource;
  const light =
    resource?.saveSelection ||
    resource?.kind === 'media' ||
    resource?.kind === 'market-image' ||
    resource?.kind === 'decoration' ||
    resource?.kind === 'mail-attachment' ||
    resource?.kind === 'assistant-artifact' ||
    resource?.kind === 'analytics-report' ||
    (resource?.kind === 'annual-report' && resource.output?.extension === 'png');
  const complete = completeExportResult(task);
  const readyForDelivery =
    !task.save || task.save.status === 'pending' || task.save.status === 'saved';
  return {
    manual:
      !['pending', 'running'].includes(task.status) &&
      task.save?.status !== 'saving' &&
      !task.isFinalizing,
    auto: Boolean(light && complete && task.save?.status === 'saved'),
    canConfirmDelivery: complete && readyForDelivery,
    autoOnDelivery: Boolean(light && complete && readyForDelivery),
  };
}

export function flashArchivePolicy(
  task: Pick<FlashDownloadBatch, 'interrupted' | 'status' | 'files' | 'resolutionErrors'>,
) {
  return {
    manual: ['done', 'failed', 'cancelled'].includes(task.status),
    auto:
      !task.interrupted &&
      task.status === 'done' &&
      task.files.length > 0 &&
      task.files.every((file) => file.status === 'done') &&
      !task.resolutionErrors?.length,
  };
}

export function roamingArchivePolicy(job: {
  status: RoamingJobStatus;
  targets: readonly unknown[];
  observed: number;
  plannedSeqs?: number;
  remainingSeqs?: number;
  unparsedOrEmpty?: number;
}) {
  return {
    manual: job.status !== 'running' && job.status !== 'pausing',
    auto:
      job.status === 'completed' &&
      job.targets.length > 0 &&
      !job.remainingSeqs &&
      !job.unparsedOrEmpty &&
      (job.observed > 0 || job.plannedSeqs === 0),
  };
}

export function backgroundArchivePolicy(
  task: Pick<
    BackgroundTask,
    'status' | 'kind' | 'reportId' | 'groupAlbum' | 'subtasks' | 'needsConfirmation' | 'destination'
  >,
) {
  return {
    manual: task.status !== 'running',
    auto:
      !task.needsConfirmation &&
      task.status === 'completed' &&
      (task.kind === 'forward' ||
        task.kind === 'qzone-share' ||
        task.kind === 'favorite-import' ||
        task.kind === 'calendar' ||
        (task.kind === 'resource' && task.destination === 'resource-cleanup') ||
        (task.kind === 'album-upload' && Boolean(task.groupAlbum)) ||
        (task.kind === 'analysis' && Boolean(task.reportId))) &&
      !task.subtasks?.some((part) => part.failed),
  };
}

export function observedBackgroundTask(task: BackgroundTask | undefined) {
  if (task && backgroundArchivePolicy(task).auto)
    return { id: `background:host:${task.id}`, result: backgroundResult(task) };
}

export function backgroundResumeAction(task: Pick<BackgroundTask, 'status' | 'actions'>) {
  return task.status === 'paused'
    ? task.actions.find((action) => action.id === 'resume' || action.id === 'continue')
    : undefined;
}

export function backgroundResult(task: Pick<BackgroundTask, 'status' | 'updatedAt'>) {
  return `${task.status}:${task.updatedAt}`;
}

export function flashResult(task: Pick<FlashDownloadBatch, 'status' | 'finishedAt'>) {
  return `${task.status}:${task.finishedAt ?? ''}`;
}

export function roamingResult(task: { status: RoamingJobStatus; updatedAt?: number }) {
  return `${task.status}:${task.updatedAt ?? ''}`;
}
