import { useEffect, useMemo, useRef, useState } from 'react';
import { client } from '../trpc/client';
import type { MessageWire } from '../views/workspace/types';
import type { QQWriteBinding } from './useQQWriteSession';

type StoredName = Awaited<
  ReturnType<typeof client.account.recordedGroupSenderNames.query>
>[number]['sender'];
type WindowRow = { msgId: string; source?: string; livePush?: true };
type NameTarget = { kind: 'group' | 'c2c'; conv: string };
type Snapshot = { scope: string; names: ReadonlyMap<string, StoredName | null> };
const EMPTY_ROWS: readonly WindowRow[] = [];
const EMPTY_NAMES: Snapshot['names'] = new Map();

function canReadRecordedName(row: WindowRow) {
  return !row.livePush && row.source !== 'roaming' && /^-?\d{1,20}$/.test(row.msgId);
}

export function useRecordedSenderNames(
  target: NameTarget | null,
  binding: QQWriteBinding | null | undefined,
  rows: readonly WindowRow[],
  trackMissing = false,
) {
  const uin = binding?.expectedAccountUin;
  const configId = binding?.expectedAccountConfigId;
  const kind = target?.kind;
  const conv = target?.conv;
  const scope = kind && conv && uin && configId ? JSON.stringify([uin, configId, kind, conv]) : '';
  const activeRows = scope ? rows : EMPTY_ROWS;
  const cache = useRef<Snapshot>(undefined);
  const [snapshot, setSnapshot] = useState<Snapshot>();

  useEffect(() => {
    if (!scope || !kind || !conv || !uin || !configId) {
      if (cache.current) {
        cache.current = undefined;
        setSnapshot(undefined);
      }
      return;
    }
    const names = new Map(cache.current?.scope === scope ? cache.current.names : undefined);
    const ids = [
      ...new Set(activeRows.flatMap((row) => (canReadRecordedName(row) ? [row.msgId] : []))),
    ];
    const visible = new Set(ids);
    for (const id of names.keys()) if (!visible.has(id)) names.delete(id);
    const missing = ids.filter((id) => !names.has(id));
    if (!missing.length) {
      cache.current = { scope, names };
      return;
    }
    const controller = new AbortController();
    const read = async () => {
      for (let offset = 0; offset < missing.length; offset += 200) {
        const batch = missing.slice(offset, offset + 200);
        const input = {
          expectedAccountUin: uin,
          expectedAccountConfigId: configId,
          msgIds: batch,
        };
        const options = { signal: controller.signal };
        const result =
          kind === 'group'
            ? await client.account.recordedGroupSenderNames.query(
                { ...input, groupCode: conv },
                options,
              )
            : await client.account.recordedC2cSenderNames.query(
                { ...input, peerUid: conv },
                options,
              );
        if (controller.signal.aborted) return;
        for (const id of batch) names.set(id, null);
        for (const { msgId, sender } of result) names.set(msgId, sender);
        cache.current = { scope, names };
        if (trackMissing || result.length) setSnapshot({ scope, names: new Map(names) });
      }
    };
    void read().catch((error: unknown) => {
      if (!controller.signal.aborted) console.warn('[消息] 读取历史称呼失败', error);
    });
    return () => controller.abort();
  }, [scope, kind, conv, uin, configId, activeRows, trackMissing]);

  if (!scope) return undefined;
  if (snapshot?.scope === scope) return snapshot.names;
  return trackMissing ? EMPTY_NAMES : undefined;
}

export function useRecordedSenderNameProjection(
  target: NameTarget | null,
  binding: QQWriteBinding | null | undefined,
  rows: readonly MessageWire[],
) {
  const names = useRecordedSenderNames(target, binding, rows, true);
  const projections = useMemo(() => new WeakMap<MessageWire, MessageWire>(), []);
  return useMemo(() => {
    if (!names) return undefined;
    return (row: MessageWire): MessageWire => {
      if (!row.livePush && !canReadRecordedName(row)) return row;
      // 推送行要等落库后才能读当时称呼。读成功但没有称呼的行可以回落到当前称呼。
      const recordedName = row.livePush ? undefined : names.get(row.msgId);
      if (recordedName === null) return row;
      const senderAtTime = recordedName ?? row.senderAtTime;
      const historicalSenderNamePending: true | undefined = senderAtTime ? undefined : true;
      const previous = projections.get(row);
      if (
        previous &&
        previous.senderAtTime === senderAtTime &&
        previous.historicalSenderNamePending === historicalSenderNamePending
      )
        return previous;
      const projected: MessageWire = { ...row, senderAtTime, historicalSenderNamePending };
      projections.set(row, projected);
      return projected;
    };
  }, [names, projections]);
}
