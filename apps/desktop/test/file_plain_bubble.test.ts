import { expect, it } from 'vitest';
import { isFileCardMessage } from '../src/renderer/src/lib/plainBubble';
import { BUBBLE_CONTENT } from '../src/renderer/src/lib/dressSkin';

it.each(['file', 'onlineFile', 'onlineFolder'])('单独一条 %s 消息不套个性气泡', (type) => {
  expect(isFileCardMessage([{ type, data: { fileName: 'report.txt' } }])).toBe(true);
});

it('文件混在正文里时仍按普通消息接受装扮', () => {
  expect(
    isFileCardMessage([
      { type: 'text', data: { textContent: '看这个文件' } },
      { type: 'file', data: { fileName: 'report.txt' } },
    ]),
  ).toBe(false);
});

it('空文本占位不算正文，文件卡仍单独成条', () => {
  expect(
    isFileCardMessage([
      { type: 'text', data: { textContent: '' } },
      { type: 'file', data: { fileName: 'report.txt' } },
    ]),
  ).toBe(true);
});

it('引用 + 文件不是「整条只有一个文件卡」', () => {
  expect(
    isFileCardMessage([
      { type: 'reply', data: { origMsgSeq: 1 } },
      { type: 'file', data: { fileName: 'report.txt' } },
    ]),
  ).toBe(false);
});

it.each(['pic', 'video', 'text', 'ptt', 'multiMsg', 'ark'])('%s 消息不按文件卡处理', (type) => {
  expect(isFileCardMessage([{ type, data: {} }])).toBe(false);
});

it('没有元素或元素缺失时安全返回 false', () => {
  expect(isFileCardMessage(undefined)).toBe(false);
  expect(isFileCardMessage([])).toBe(false);
});

it('文件卡被排除在个性气泡绘制之外，但不在「无气泡」列表里', () => {
  // 排除个性气泡：九宫格底图不会压在卡片上。
  expect(BUBBLE_CONTENT).toContain(':not(.qq-plain-bubble)');
  // 不是「无气泡」：普通气泡的底色和留白仍然生效。
  expect(BUBBLE_CONTENT).not.toContain(':not(.qq-message-inline)');
});
