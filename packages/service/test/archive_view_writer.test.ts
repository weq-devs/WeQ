import ExcelJS from 'exceljs';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openArchiveView, writeArchiveView } from '../src/account/export/archive_view_writer';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, createWriteStream: vi.fn(fs.createWriteStream) };
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'weq-archive-view-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

it('扫描失败时先关闭 XLSX 输出，再向调用方抛出原始错误', async () => {
  const failure = new Error('扫描中断');
  await expect(
    writeArchiveView(join(dir, 'partial.xlsx'), 'xlsx', async () => {
      throw failure;
    }),
  ).rejects.toBe(failure);
  expect(vi.mocked(createWriteStream).mock.results.at(-1)?.value.closed).toBe(true);
});

it('XLSX 提交后可以读回表头', async () => {
  const path = join(dir, 'complete.xlsx');
  const view = await openArchiveView(path, 'xlsx');
  expect(await view.commit()).toBeGreaterThan(0);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path);
  expect(workbook.worksheets[0]?.getCell('A1').value).toBe('对象类型');
});

it('XLSX 输出路径不存在时提交失败且可重复中止', async () => {
  const view = await openArchiveView(join(dir, 'missing', 'file.xlsx'), 'xlsx');
  await expect(view.commit()).rejects.toMatchObject({ code: 'ENOENT' });
  await view.abort();
  await view.abort();
});
