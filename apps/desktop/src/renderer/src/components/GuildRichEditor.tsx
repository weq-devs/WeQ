/**
 * 频道发帖 / 评论共用的富文本编辑框。
 *
 * 正文是一个 `contentEditable`：普通文字是文本节点，@ 成员和系统表情是
 * `contentEditable=false` 的原子节点（`data-weq-mention` / `data-weq-face`）。
 * 提交时把 DOM 走一遍还原成频道协议要的 `contents` 片段数组，表情与 @ 的位置
 * 因而不会丢。图片只做本地预览，真正上传由调用方在提交时完成。
 */

import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  useDeferredValue,
  type ClipboardEvent,
} from 'react';
import { AtSign, ImagePlus, Smile, X } from 'lucide-react';
import { chooseBrowserFiles } from '../lib/accountFilePicker';
import { emojiUrl } from '../lib/resourceUrl';
import { visibleViewport } from '../lib/visibleViewport';
import { trpc } from '../trpc/client';
import { FacePicker, type FaceChoice } from './compose/FacePicker';
import { QqAvatar } from './QqAvatar';
import '../styles/guild-compose.css';

export type GuildContent =
  | { type: 'text'; text: string }
  | { type: 'mention'; tinyId: string; nickname: string }
  | { type: 'face'; id: string };

export interface GuildRichEditorHandle {
  /** 当前正文片段、待上传图片和纯文本（用于判空 / 计数）。 */
  read(): { contents: GuildContent[]; images: File[]; text: string };
  clear(): void;
  focus(): void;
}

const MAX_TEXT = 2000;
const IMAGE_MAX_BYTES = 10 * 1024 * 1024;

/** 把编辑器 DOM 还原成协议片段；块级换行压成 `\n`，首尾空白去掉。 */
export function readGuildEditorContents(root: HTMLElement): {
  contents: GuildContent[];
  text: string;
} {
  const contents: GuildContent[] = [];
  let text = '';

  const flush = () => {
    if (!text) return;
    contents.push({ type: 'text', text });
    text = '';
  };

  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      text += (node.textContent ?? '').replace(/\u00a0/g, ' ');
      return;
    }
    if (!(node instanceof HTMLElement)) return;
    if (node.dataset.weqMention) {
      flush();
      contents.push({
        type: 'mention',
        tinyId: node.dataset.weqMention,
        nickname: node.dataset.weqName || '',
      });
      return;
    }
    if (node.dataset.weqFace) {
      flush();
      contents.push({ type: 'face', id: node.dataset.weqFace });
      return;
    }
    if (node.tagName === 'BR') {
      text += '\n';
      return;
    }
    const block = node.tagName === 'DIV' || node.tagName === 'P';
    if (block && text && !text.endsWith('\n')) text += '\n';
    for (const child of node.childNodes) walk(child);
    if (block && text && !text.endsWith('\n')) text += '\n';
  };

  for (const child of root.childNodes) walk(child);
  flush();

  // 首尾只有空白 / 换行的文本片段没有意义，顺手把连续换行收紧。
  const trimmed = contents.flatMap((part, index): GuildContent[] => {
    if (part.type !== 'text') return [part];
    let value = part.text.replace(/\n{3,}/g, '\n\n');
    if (index === 0) value = value.replace(/^\s+/, '');
    if (index === contents.length - 1) value = value.replace(/\s+$/, '');
    return value ? [{ type: 'text', text: value }] : [];
  });

  const plain = trimmed
    .map((part) =>
      part.type === 'text'
        ? part.text
        : part.type === 'mention'
          ? `@${part.nickname || part.tinyId}`
          : '[表情]',
    )
    .join('');
  return { contents: trimmed, text: plain };
}

function isEditorRange(editor: HTMLElement, range: Range): boolean {
  return editor.contains(range.startContainer) && editor.contains(range.endContainer);
}

export const GuildRichEditor = forwardRef<
  GuildRichEditorHandle,
  {
    binding: { expectedAccountUin: string; expectedAccountConfigId: string };
    guildId: string;
    /** 帖子最多 9 张，评论只允许 1 张。 */
    maxImages?: number;
    placeholder: string;
    disabled?: boolean;
    onSubmit?: () => void;
  }
>(function GuildRichEditor(
  { binding, guildId, maxImages = 9, placeholder, disabled, onSubmit },
  ref,
) {
  const inputAreaRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const savedRange = useRef<Range | null>(null);
  const [empty, setEmpty] = useState(true);
  const [images, setImages] = useState<{ file: File; preview: string }[]>([]);
  const [panel, setPanel] = useState<'face' | 'mention' | null>(null);
  const [keyword, setKeyword] = useState('');
  const deferredKeyword = useDeferredValue(keyword);
  const members = trpc.account.guild.members.useQuery(
    { ...binding, guild: guildId, ...(deferredKeyword.trim() ? { keyword: deferredKeyword } : {}) },
    { enabled: panel === 'mention', staleTime: 30_000, retry: false },
  );

  useLayoutEffect(() => {
    const inputArea = inputAreaRef.current;
    const view = inputArea?.ownerDocument.defaultView;
    if (!panel || !inputArea || !view) return;

    const place = () => {
      // 浮层从输入框底边向上展开，矮窗口内由候选列表滚动。
      const { bottom } = inputArea.getBoundingClientRect();
      const height = Math.max(0, Math.floor(bottom - visibleViewport(view).top - 8));
      inputArea.style.setProperty('--weq-guild-picker-max-height', `${height}px`);
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(inputArea);
    const dialog = inputArea.closest('[role="dialog"]');
    if (dialog) observer.observe(dialog);
    view.addEventListener('resize', place);
    view.visualViewport?.addEventListener('resize', place);
    view.visualViewport?.addEventListener('scroll', place);
    return () => {
      observer.disconnect();
      view.removeEventListener('resize', place);
      view.visualViewport?.removeEventListener('resize', place);
      view.visualViewport?.removeEventListener('scroll', place);
    };
  }, [panel]);

  function saveSelection(editor: HTMLElement): void {
    const selection = editor.ownerDocument.getSelection();
    if (!selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    if (isEditorRange(editor, range)) savedRange.current = range.cloneRange();
  }

  function togglePanel(next: 'face' | 'mention'): void {
    const editor = editorRef.current;
    // 搜索框会抢走焦点，必须在挂载选择面板之前保存正文选区。
    if (editor && editor.ownerDocument.activeElement === editor) saveSelection(editor);
    setPanel(panel === next ? null : next);
    setKeyword('');
  }

  function insertNodes(editor: HTMLElement, ...nodes: Node[]): void {
    const document = editor.ownerDocument;
    const range = savedRange.current ?? document.createRange();
    if (!savedRange.current || !isEditorRange(editor, range)) {
      range.selectNodeContents(editor);
      range.collapse(false);
    }
    const fragment = document.createDocumentFragment();
    fragment.append(...nodes);
    const last = fragment.lastChild;
    if (!last) return;

    editor.focus();
    range.deleteContents();
    range.insertNode(fragment);
    range.setStartAfter(last);
    range.collapse(true);
    const selection = document.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    savedRange.current = range.cloneRange();
    setPanel(null);
    syncEmpty();
  }

  const syncEmpty = () => {
    const editor = editorRef.current;
    if (!editor) return;
    setEmpty(!editor.textContent?.trim() && !editor.querySelector('[data-weq-face]'));
  };

  // 组件卸载时释放预览 URL，避免长会话里堆住 blob。
  const previews = useRef<string[]>([]);
  useEffect(
    () => () => {
      for (const url of previews.current) URL.revokeObjectURL(url);
      previews.current = [];
    },
    [],
  );

  useImperativeHandle(ref, () => ({
    read() {
      const editor = editorRef.current;
      const draft = editor ? readGuildEditorContents(editor) : { contents: [], text: '' };
      return { ...draft, images: images.map(({ file }) => file) };
    },
    clear() {
      const editor = editorRef.current;
      if (editor) editor.innerHTML = '';
      savedRange.current = null;
      setEmpty(true);
      for (const image of images) URL.revokeObjectURL(image.preview);
      setImages([]);
      setPanel(null);
      setKeyword('');
    },
    focus() {
      editorRef.current?.focus();
    },
  }));

  function insertMention(tinyId: string, name: string, avatarUrl: string): void {
    const editor = editorRef.current;
    if (!editor) return;
    const document = editor.ownerDocument;
    const chip = document.createElement('span');
    chip.className = 'weq-guild-compose-mention';
    chip.contentEditable = 'false';
    chip.dataset.weqMention = tinyId;
    chip.dataset.weqName = name;
    chip.title = `${name}（${tinyId}）`;
    // 渲染层 CSP 只放行 qlogo；频道 profile CDN 的头像不塞进正文，避免破图。
    if (
      avatarUrl &&
      URL.canParse(avatarUrl) &&
      new URL(avatarUrl).hostname === 'thirdqq.qlogo.cn'
    ) {
      const avatar = document.createElement('img');
      avatar.src = avatarUrl;
      avatar.alt = '';
      avatar.draggable = false;
      avatar.referrerPolicy = 'no-referrer';
      chip.append(avatar);
    }
    chip.append(document.createTextNode(`@${name}`));
    insertNodes(editor, chip, document.createTextNode('\u00a0'));
  }

  function insertFace(face: FaceChoice): void {
    const editor = editorRef.current;
    if (!editor) return;
    const document = editor.ownerDocument;
    const chip = document.createElement('span');
    chip.className = 'weq-guild-compose-face';
    chip.contentEditable = 'false';
    chip.dataset.weqFace = String(face.faceId);
    chip.dataset.weqFaceText = face.faceText;
    chip.title = face.faceText;
    const image = document.createElement('img');
    image.src = emojiUrl(String(face.faceId), 'apng', `${face.faceId}.png`);
    image.alt = face.faceText;
    image.draggable = false;
    image.addEventListener('error', () => {
      image.replaceWith(document.createTextNode(`[${face.faceText}]`));
    });
    chip.append(image);
    insertNodes(editor, chip);
  }

  async function addImages(): Promise<void> {
    if (images.length >= maxImages) return;
    const picked = await chooseBrowserFiles('image/*', maxImages > 1);
    const next: { file: File; preview: string }[] = [];
    for (const file of picked) {
      if (images.length + next.length >= maxImages) break;
      if (!file.type.startsWith('image/')) continue;
      if (!file.size || file.size > IMAGE_MAX_BYTES) continue;
      const preview = URL.createObjectURL(file);
      previews.current.push(preview);
      next.push({ file, preview });
    }
    if (next.length) setImages((current) => [...current, ...next].slice(0, maxImages));
  }

  function removeImage(preview: string): void {
    URL.revokeObjectURL(preview);
    previews.current = previews.current.filter((url) => url !== preview);
    setImages((current) => current.filter((image) => image.preview !== preview));
  }

  function onPaste(event: ClipboardEvent<HTMLDivElement>): void {
    // 只收纯文本：网页样式和图片走上传按钮，不把外部 HTML 塞进编辑器。
    event.preventDefault();
    const text = event.clipboardData.getData('text/plain');
    if (text) document.execCommand('insertText', false, text.slice(0, MAX_TEXT));
  }

  return (
    <div className="weq-guild-compose-editor">
      <div ref={inputAreaRef} className="weq-guild-compose-input-area">
        <div
          ref={editorRef}
          className="weq-guild-compose-input"
          contentEditable={!disabled}
          role="textbox"
          aria-multiline="true"
          aria-label={placeholder}
          data-placeholder={placeholder}
          data-empty={empty ? 'true' : 'false'}
          suppressContentEditableWarning
          onInput={(event) => {
            saveSelection(event.currentTarget);
            syncEmpty();
          }}
          onSelect={(event) => saveSelection(event.currentTarget)}
          onPaste={onPaste}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault();
              onSubmit?.();
            }
          }}
        />
        {panel === 'face' && (
          <div className="weq-guild-compose-popover weq-guild-compose-face-panel">
            <FacePicker purpose="status" onPick={insertFace} />
          </div>
        )}
        {panel === 'mention' && (
          <div className="weq-guild-compose-popover weq-guild-compose-mention-panel">
            <input
              className="weq-guild-compose-mention-search"
              aria-label="搜索成员"
              placeholder="搜索频道成员"
              autoFocus
              maxLength={32}
              value={keyword}
              onChange={(event) => setKeyword(event.currentTarget.value)}
            />
            <div className="weq-guild-compose-mention-list" role="listbox" aria-label="频道成员">
              {members.isInitialLoading ? (
                <p className="weq-guild-compose-mention-status" role="status">
                  正在加载成员…
                </p>
              ) : members.isError ? (
                <p className="weq-guild-compose-mention-status" role="status">
                  {members.error.message}
                </p>
              ) : members.data?.items.length ? (
                members.data.items.map((member) => (
                  <button
                    key={member.tinyId}
                    type="button"
                    role="option"
                    aria-selected={false}
                    className="weq-guild-compose-mention-item"
                    onClick={() =>
                      insertMention(
                        member.tinyId,
                        member.name || `用户${member.tinyId}`,
                        member.avatarUrl,
                      )
                    }
                  >
                    <QqAvatar url={member.avatarUrl} size={22} />
                    <span>{member.name || `用户${member.tinyId}`}</span>
                  </button>
                ))
              ) : (
                <p className="weq-guild-compose-mention-status" role="status">
                  {deferredKeyword.trim() ? '没有匹配的成员' : '暂无成员'}
                </p>
              )}
            </div>
          </div>
        )}
      </div>
      {images.length > 0 && (
        <div className="weq-guild-compose-previews" data-count={images.length}>
          {images.map((image) => (
            <div className="weq-guild-compose-preview" key={image.preview}>
              <img src={image.preview} alt={image.file.name || '待上传图片'} />
              <button
                type="button"
                title="移除图片"
                aria-label="移除图片"
                onClick={() => removeImage(image.preview)}
              >
                <X size={12} aria-hidden />
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="weq-guild-compose-toolbar">
        <div className="weq-guild-compose-tools">
          <button
            type="button"
            className="weq-guild-compose-tool"
            aria-label="提及成员"
            aria-pressed={panel === 'mention'}
            disabled={disabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => togglePanel('mention')}
          >
            <AtSign size={16} aria-hidden />
          </button>
          <button
            type="button"
            className="weq-guild-compose-tool"
            aria-label="选择表情"
            aria-pressed={panel === 'face'}
            disabled={disabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => togglePanel('face')}
          >
            <Smile size={16} aria-hidden />
          </button>
          <button
            type="button"
            className="weq-guild-compose-tool"
            aria-label="添加图片"
            title={images.length ? `添加图片（${images.length}/${maxImages}）` : '添加图片'}
            disabled={disabled || images.length >= maxImages}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => void addImages()}
          >
            <ImagePlus size={16} aria-hidden />
            {maxImages > 1 && (
              <span className="weq-guild-compose-count">
                {images.length}/{maxImages}
              </span>
            )}
          </button>
        </div>
        <span className="weq-guild-compose-hint">Ctrl + Enter 发送</span>
      </div>
    </div>
  );
});
