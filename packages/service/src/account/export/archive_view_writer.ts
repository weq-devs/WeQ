import ExcelJS from 'exceljs';
import { createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { finished } from 'node:stream/promises';
import { createExportWriter } from './stream_utils';
import { escapeCsv } from './table_writer';
import type { ArchiveEntry } from './archive';
import type { ExportResult } from './types';

const headings = ['对象类型', '对象身份', '内容', '附加属性', '资源'];
const escapeHtml = (text: string) =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

export interface ArchiveViewWriter {
  /** 逐条写入一条归档记录；失败后的写入器不应再继续使用。 */
  emit(entry: ArchiveEntry): Promise<void>;
  /** 写尾部并收尾，返回最终文件大小。 */
  commit(): Promise<number>;
  /** 失败路径收尾：尽力关闭底层句柄，保留已写入的部分内容。 */
  abort(): Promise<void>;
}

/**
 * 打开一个派生视图写入器；同一批记录的多个视图可各自打开后共享一次扫描，
 * 由调用方逐条扇出并统一收尾。
 */
export async function openArchiveView(
  path: string,
  format: 'txt' | 'csv' | 'xlsx' | 'html',
): Promise<ArchiveViewWriter> {
  // ExcelJS 到提交阶段才监听输出错误，提前接管流以处理打开失败和扫描中止。
  const output = format === 'xlsx' ? createWriteStream(path) : null;
  const completed = output ? finished(output) : null;
  let outputError: unknown;
  completed?.catch((error) => {
    outputError = error;
  });
  const workbook = output
    ? new ExcelJS.stream.xlsx.WorkbookWriter({
        stream: output,
        useStyles: false,
        useSharedStrings: false,
      })
    : null;
  const sheet = workbook?.addWorksheet('导出数据');
  const writer = workbook ? null : createExportWriter(path);
  const write = async (text: string) => {
    if (writer) await writer.write(text);
  };
  sheet?.addRow(headings).commit();
  if (format === 'csv') await write(`\uFEFF${headings.map(escapeCsv).join(',')}\r\n`);
  if (format === 'html')
    await write(
      `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>导出数据</title><style>body{font:14px/1.5 system-ui;margin:16px;color:#202124;background:#fff}table{border-collapse:collapse;width:100%;table-layout:fixed}td,th{border:1px solid #ccc;padding:8px;vertical-align:top;overflow-wrap:anywhere;white-space:pre-wrap}@media(prefers-color-scheme:dark){body{color:#eee;background:#161616}td,th{border-color:#555}}</style><table><thead><tr>${headings.map((heading) => `<th>${escapeHtml(heading)}</th>`).join('')}</tr></thead><tbody>`,
    );
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    if (writer) await writer.end();
  };
  return {
    async emit(entry) {
      if (outputError) throw outputError;
      const cells = [
        entry.record.kind,
        entry.record.id,
        JSON.stringify(entry.record.data),
        JSON.stringify(entry.record.native ?? {}),
        JSON.stringify(entry.resources ?? []),
      ];
      if (sheet) sheet.addRow(cells).commit();
      else if (format === 'csv') await write(`${cells.map(escapeCsv).join(',')}\r\n`);
      else if (format === 'html')
        await write(`<tr>${cells.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`);
      else
        await write(`${cells.map((cell, index) => `${headings[index]}: ${cell}`).join('\n')}\n\n`);
    },
    async commit() {
      if (format === 'html') await write('</tbody></table></html>');
      if (sheet && workbook && completed) {
        if (outputError) throw outputError;
        sheet.commit();
        await Promise.all([workbook.commit(), completed]);
      }
      await close();
      return (await stat(path)).size;
    },
    async abort() {
      output?.destroy();
      await completed?.catch(() => {});
      await close().catch(() => {});
    },
  };
}

/** 元数据与资源视图共用正式记录，不为 TXT/表格另留隐藏 JSON 正文。 */
export async function writeArchiveView(
  path: string,
  format: 'txt' | 'csv' | 'xlsx' | 'html',
  produce: (emit: (entry: ArchiveEntry) => Promise<void>) => Promise<ExportResult>,
): Promise<ExportResult> {
  const view = await openArchiveView(path, format);
  try {
    const result = await produce(view.emit);
    const fileSize = await view.commit();
    return { ...result, filePath: path, format, fileSize };
  } catch (error) {
    await view.abort();
    throw error;
  }
}
