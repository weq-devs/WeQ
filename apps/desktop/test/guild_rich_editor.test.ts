import { describe, expect, it } from 'vitest';
import { readGuildEditorContents } from '../src/renderer/src/components/GuildRichEditor';

describe('频道编辑器正文还原', () => {
  it('保留 @、表情和块级换行，去掉首尾空白', () => {
    const root = document.createElement('div');
    root.innerHTML =
      '  第一行<div>第二行 <span data-weq-mention="42" data-weq-name="冷语枫">@冷语枫</span>\u00a0' +
      '<span data-weq-face="14" data-weq-face-text="微笑"><img alt="微笑"></span></div>' +
      '<div><br></div>结尾  ';

    expect(readGuildEditorContents(root)).toEqual({
      contents: [
        { type: 'text', text: '第一行\n第二行 ' },
        { type: 'mention', tinyId: '42', nickname: '冷语枫' },
        { type: 'text', text: ' ' },
        { type: 'face', id: '14' },
        { type: 'text', text: '\n结尾' },
      ],
      text: '第一行\n第二行 @冷语枫 [表情]\n结尾',
    });
  });

  it('空编辑器输出空正文', () => {
    const root = document.createElement('div');
    root.innerHTML = '<div><br></div><div><br></div>';
    expect(readGuildEditorContents(root)).toEqual({ contents: [], text: '' });
  });
});
