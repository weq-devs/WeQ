import type { SqlValue } from '@weq/native';
import type { QqDb } from '../qq_db';
import { databaseRequestSignal, withDatabasePriority } from '../query_schedule';
import { type GroupSenderNameFilter, readSenderNames } from './group_sender_history';

export type ProfileNameFilter = Pick<
  GroupSenderNameFilter,
  'groupCode' | 'limit' | 'offset' | 'signal'
> & {
  senderUid: string;
  summary?: boolean;
  historyName?: string;
  statusOnly?: boolean;
};

const PREVIEW_MESSAGES = 8192;

/** 按消息时间计算连续时段，QQ 昵称跨群合并，群昵称各群独立。 */
export function readProfileSenderNamePeriods(
  qq: QqDb,
  filter: Omit<ProfileNameFilter, 'limit'> & { limit?: number },
  preview = false,
) {
  return withDatabasePriority(
    preview ? 'interactive' : 'background',
    async () => {
      const columns = await qq.tableColumns('group_msg_table');
      const display = columns.has('40090');
      const nickname = !filter.groupCode && columns.has('40093');
      if (!display && !nickname) return [];

      const params: SqlValue[] = [filter.senderUid];
      if (filter.groupCode) params.push(filter.groupCode);
      if (filter.historyName !== undefined) params.push(filter.historyName);
      if (filter.limit !== undefined) params.push(filter.limit, filter.offset ?? 0);
      const kinds = [...(display ? ["('display')"] : []), ...(nickname ? ["('nickname')"] : [])];
      const field = (column: string) => (columns.has(column) ? `trim(m."${column}")` : 'NULL');
      // 只访问末尾一小段物理记录，避免冷启动先物化整批无关发送者的数据。
      const recent = preview
        ? `AND m.rowid >= COALESCE(
             (SELECT rowid FROM group_msg_table ORDER BY rowid DESC LIMIT 1 OFFSET ${PREVIEW_MESSAGES - 1}),
             (SELECT min(rowid) FROM group_msg_table)
           )`
        : '';
      return qq.query(
        `WITH kinds(kind) AS (VALUES ${kinds.join(',')}), observations AS (
          SELECT CASE WHEN kind='display' THEN m."40027" END AS groupCode,
            m."40020" AS uid, m."40033" AS uin, kind,
            CASE kind WHEN 'display' THEN ${display ? field('40090') : 'NULL'}
              ELSE ${nickname ? field('40093') : 'NULL'} END AS name,
            printf('%020d:%020d:%020d:%s',m."40050",m."40001",m."40003",m."40027") AS evidence
          FROM group_msg_table AS m ${preview ? 'NOT INDEXED' : ''} CROSS JOIN kinds
          WHERE m."40020"=? AND m."40011">1 AND m."40011"<>5 AND m."40050">0
            AND ${filter.groupCode ? 'm."40027"=?' : 'CAST(m."40027" AS INTEGER)>0'} ${recent}
        ), changes AS (
          SELECT *, name IS NOT LAG(name) OVER timeline AS starts,
            name IS NOT LEAD(name) OVER timeline AS ends
          FROM observations WHERE name <> ''
          WINDOW timeline AS (PARTITION BY kind,groupCode ORDER BY evidence)
        ), boundaries AS (
          SELECT *, LEAD(evidence) OVER timeline AS following
          FROM changes WHERE starts OR ends
          WINDOW timeline AS (PARTITION BY kind,groupCode ORDER BY evidence)
        ), periods AS (
          SELECT groupCode,uid,uin,name,kind,evidence AS first,CASE WHEN ends THEN evidence ELSE following END AS last
          FROM boundaries WHERE starts
        )
        SELECT groupCode,uid,uin,name,kind,${filter.summary ? 'min(first) AS first,max(last) AS last' : 'first,last'}
        FROM periods
        ${filter.historyName === undefined ? '' : `WHERE name=? ${filter.groupCode ? '' : 'AND groupCode IS NULL'}`}
        ${filter.summary ? 'GROUP BY groupCode,name,kind' : ''}
        ORDER BY groupCode IS NOT NULL, last DESC, groupCode, first DESC
        ${filter.limit === undefined ? '' : 'LIMIT ? OFFSET ?'}`,
        params,
      );
    },
    filter.signal ?? databaseRequestSignal(),
  );
}

export async function profileSenderNamePeriods(qq: QqDb, filter: ProfileNameFilter) {
  return readSenderNames(await readProfileSenderNamePeriods(qq, filter));
}
