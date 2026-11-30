import type { MessageDbNotice, MessageDbTarget } from '../shared/message_read';

/** 定向通知即时发出，文件兜底合并投递并携带该文件事件已通知的会话。 */
export function createDbChangeNotification<T extends { at: number }>(
  emit: (notice: MessageDbNotice) => void,
  delayMs = 200,
) {
  const notified = new WeakMap<T, Map<string, MessageDbTarget>>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let latest: T | undefined;
  let disposed = false;
  return {
    request(value: T) {
      if (disposed) return;
      latest = value;
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        const pending = latest;
        latest = undefined;
        if (!pending || disposed) return;
        const targets = notified.get(pending);
        notified.delete(pending);
        emit({
          at: pending.at,
          ...(targets?.size ? { notifiedTargets: [...targets.values()] } : {}),
        });
      }, delayMs);
    },
    publishTargets(file: T, targets: MessageDbTarget[]) {
      if (disposed || !targets.length) return;
      emit({ at: file.at, targets });
      let delivered = notified.get(file);
      if (!delivered) {
        delivered = new Map();
        notified.set(file, delivered);
      }
      for (const target of targets) delivered.set(`${target.kind}:${target.conv}`, target);
    },
    dispose() {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      latest = undefined;
      latest = undefined;
    },
  };
}
