import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { ForwardMultiMsgPreview } from '../src/renderer/src/components/ForwardWindow';

it('合并转发卡片不按字符数硬截断预览文案，仅规范化空白并保留前 4 行交由 CSS 省略', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const longTitle = '这是一个超过三十六个字符的群聊名称用于验证标题不会被固定字数截断的聊天记录';
  const longSummary = '查看1234567890123456789条转发消息';
  const lines = [
    'VeryLongLatinDisplayName: 后面还有很长一段中文正文内容不会被二十五字符硬截断🎵',
    'VeryLongLatinDisplayName: 含换行\n\n和多空格   的预览行',
    'Alice: 第三行预览',
    'Bob: 第四行预览',
    'Carol: 第五行不展示',
  ];
  const xmlContent = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<msg serviceID="35" m_resid="fixture-res">',
    `  <item><title>${longTitle}</title>${lines.map((line) => `<title>${line}</title>`).join('')}<summary>${longSummary}</summary></item>`,
    '  <source name="群聊的聊天记录" />',
    '</msg>',
  ].join('');

  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(ForwardMultiMsgPreview, {
          data: { xmlContent },
          msgId: '1001',
          kind: 'group',
        }),
      ),
    );

    expect(host.querySelector('.weq-forward-preview-title')?.textContent).toBe(longTitle);
    const renderedLines = Array.from(host.querySelectorAll('.weq-forward-preview-line')).map(
      (node) => node.textContent,
    );
    expect(renderedLines).toEqual([
      'VeryLongLatinDisplayName: 后面还有很长一段中文正文内容不会被二十五字符硬截断🎵',
      'VeryLongLatinDisplayName: 含换行 和多空格 的预览行',
      'Alice: 第三行预览',
      'Bob: 第四行预览',
    ]);
    expect(host.querySelector('.weq-forward-preview-summary')?.textContent).toBe(longSummary);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
