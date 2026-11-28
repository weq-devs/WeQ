import type { SqlRow } from '@weq/native';
import type { QqDb } from '../qq_db';
import type { NameObservation } from './sender_name_blocks';

export type SenderNameSourceRow = {
  message: string;
  uid: string;
  group: string;
  observations: NameObservation[];
};

const SIGNED_OFFSET = 1n << 63n;
const orderField = (value: string) => value.padStart(20, '0');

// 固定宽度使 SQLite 文本键也遵循时间、64 位消息 ID、群号的数值顺序。
export function senderNameEvidence(point: string) {
  const [time, id, group, seq] = point.split(':');
  return `${time}:${BigInt(id!) - SIGNED_OFFSET}:${seq}:${BigInt(group!)}`;
}

function sourceRows(rows: SqlRow[]): SenderNameSourceRow[] {
  return rows.map(([id, uid, group, uin, time, seq, display, nickname]) => {
    const message = `${group}:${id}`;
    const point = [
      orderField(String(time)),
      orderField(String(BigInt(String(id)) + SIGNED_OFFSET)),
      orderField(String(group)),
      String(seq ?? 0),
    ].join(':');
    const observations: NameObservation[] = [];
    if (display)
      observations.push({
        message,
        scope: String(group),
        name: String(display),
        point,
        uin: String(uin ?? ''),
      });
    if (nickname)
      observations.push({
        message,
        scope: '',
        name: String(nickname),
        point,
        uin: String(uin ?? ''),
      });
    return { message, uid: String(uid), group: String(group), observations };
  });
}

export async function senderNameSource(qq: QqDb) {
  const columns = await qq.tableColumns('group_msg_table');
  const display = columns.has('40090');
  const nickname = columns.has('40093');
  if (!display && !nickname) return undefined;
  const fields = `"40001","40020","40027","40033","40050","40003","40011",
    ${display ? 'trim("40090")' : 'NULL'} AS display,
    ${nickname ? 'trim("40093")' : 'NULL'} AS nickname`;
  const projection = `"40001","40020","40027","40033","40050","40003",display,nickname`;
  const visible = `"40011">1 AND "40011"<>5 AND "40050">0 AND CAST("40027" AS INTEGER)>0`;
  return {
    async page(uid: string, group: string | undefined, cursor: string | null, size: number) {
      // LIMIT spans actual source rows, including pages with no observations for this sender.
      const params = [uid, group ?? null, ...(cursor === null ? [] : [BigInt(cursor)])];
      const result = await qq.queryPage(
        `WITH wanted(uid,grp) AS (VALUES (?,?)), page AS MATERIALIZED (
          SELECT rowid AS sourceRow,${fields} FROM group_msg_table ${cursor === null ? '' : 'WHERE rowid<?'}
          ORDER BY rowid DESC LIMIT ?
        )
        SELECT ${projection},NULL,NULL FROM page,wanted
         WHERE "40020"=wanted.uid ${group ? 'AND "40027"=wanted.grp' : ''}
          AND ${visible} AND (display<>'' OR nickname<>'')
        UNION ALL SELECT NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,min(sourceRow),count(*) FROM page`,
        params,
        size,
      );
      const end = result.rows.pop();
      return {
        rows: sourceRows(result.rows),
        cursor: end?.[8] == null ? null : String(end[8]),
        scanned: Number(end?.[9] ?? 0),
        limit: result.limit,
      };
    },
    async messages(group: string, ids: readonly string[]) {
      return sourceRows(
        await qq.query(
          `WITH picked AS (SELECT ${fields} FROM group_msg_table
          WHERE "40027"=? AND "40001" IN (SELECT CAST(value AS INTEGER) FROM json_each(?)))
         SELECT ${projection} FROM picked WHERE ${visible}`,
          [group, JSON.stringify(ids)],
        ),
      );
    },
  };
}
