/**
 * 按需加载的聊天 Markdown 渲染（QQ 原生 markdownElement，以及开关打开时的纯文本消息）。
 *
 * 用 streamdown 而非手写解析器：原先 im-template 自带的 parseMarkdownBlocks 是手写状态机，
 * 围栏检测正则与段落兜底守卫不一致，遇到 ```(╬◣д◢)``` 这类「以 ``` 开头但不是合法围栏」
 * 的行时 index 不前进 → 无界 push → 渲染进程 10 秒内堆爆。已整体删除。
 *
 * 代码高亮复用 agentlab 的 shiki 插件（shikiHighlighter.ts，模块级惰性单例，跨组件共享
 * 一个 highlighter）。必须用 shiki 的纯 JS 引擎——本应用 CSP 是 `script-src 'self'`，
 * WASM 引擎会被拦下。
 *
 * parseIncompleteMarkdown 关掉：聊天记录都是定稿文本，不是 LLM 流式输出，不需要为
 * 「半截语法」做平滑收尾。
 *
 * 换行与 `==高亮==` 另外交给 remarkQqLineBreaks / remarkQqHighlight：CommonMark 的段内
 * 单换行（softbreak）在 HTML 里只是个 `\n`、被浏览器折叠成空格，而 QQ 客户端每个单换行
 * 都换行；`==文字==` 也是 QQ 自己的高亮语法。详见该文件注释。
 */

import { memo, type JSX, type ReactElement, useMemo, useState } from 'react';
import { defaultRehypePlugins, Streamdown, type BlockProps } from 'streamdown';
import remarkGfm from 'remark-gfm';
import { shikiCodeHighlighter } from '../views/agentlab/shikiHighlighter';
import { useDataSaver } from '../lib/dataSaver';
import { openLink } from '../lib/linkify';
import type { QqMarkdownProps } from './QqMarkdown';
import { imageSizeHint, normalizeBotMarkdown } from './qqBotMarkdown';
import { rehypeMessageFontSize, remarkQqHighlight, remarkQqLineBreaks } from './qqMarkdownPlugins';

const REMARK_PLUGINS = [remarkGfm, remarkQqLineBreaks, remarkQqHighlight];
const PLUGINS = { code: shikiCodeHighlighter };

/**
 * `==高亮==` 会被 remarkQqHighlight 翻成 `<mark>`，而 mark 不在 rehype-sanitize 的默认
 * 白名单里，会被静默剥成纯文字 —— 这里显式放行（无属性）。streamdown 只在这种情况下
 * 重建 rehype 链，重建后仍是 raw + sanitize + harden 三件套（只是 schema 多了 mark），
 * 所以 <script> / javascript: 链接照旧被拦。
 */
const ALLOWED_TAGS = { mark: [] };

const { raw, sanitize, harden } = defaultRehypePlugins;
// Streamdown 自定义 rehype 列表时不会应用 allowedTags，沿用同一份清洗配置并放行 mark。
const sanitizeWithMark: NonNullable<BlockProps['rehypePlugins']>[number] | undefined =
  Array.isArray(sanitize)
    ? [sanitize[0], { ...sanitize[1], tagNames: [...(sanitize[1]?.tagNames ?? []), 'mark'] }]
    : sanitize;

/**
 * 尊重 QQ 写在 alt 里的渲染尺寸（`![img#18px #18px](…)`）。不这么做的话 @ 提及
 * 前面那个 18px 的小头像会按原图铺满整行 —— 机器人卡片里最扎眼的一处错位。
 *
 * 高度必须走 aspect-ratio 而不是内联 height：气泡宽度不够时 max-width 会把宽度收窄，
 * 而内联 height 的优先级压过样式表里的 height:auto，图就被压扁了。
 */
function MarkdownImage({ src, alt, ...rest }: JSX.IntrinsicElements['img']): ReactElement | null {
  const limited = useDataSaver(
    (state) => state.enabled && state.behavior.dataSaverImageLoading !== 'original',
  );
  const [requested, setRequested] = useState<string>();
  if (!src) return null;
  const hint = imageSizeHint(alt);
  if (limited && requested !== src && /^(?:https?:)?\/\//i.test(src))
    return (
      <button type="button" className="qq-link" onClick={() => setRequested(src)}>
        {alt && !hint ? `加载图片（${alt}）` : '加载图片'}
      </button>
    );
  if (!hint) return <img {...rest} src={src} alt={alt ?? ''} />;
  return (
    <img
      {...rest}
      src={src}
      alt={alt ?? ''}
      width={hint.width}
      height={hint.height}
      style={{
        width: hint.width,
        maxWidth: '100%',
        height: 'auto',
        aspectRatio: hint.height ? `${hint.width} / ${hint.height}` : undefined,
        objectFit: 'contain',
      }}
    />
  );
}

/**
 * markdown 里的链接。复用纯文本链接那条边界（lib/linkify 的 openLink：只放行
 * http(s)、可执行后缀先确认、交系统浏览器），并套上 `qq-link` 的配色 —— streamdown
 * 默认渲染成一个只带 Tailwind 类的 <button>，而本项目的 @source 不扫 node_modules，
 * 那些类编译不出来，链接会看起来跟纯文本一模一样。
 */
function MarkdownLink({ children, href }: JSX.IntrinsicElements['a']): ReactElement {
  return (
    <button
      type="button"
      className="qq-link"
      title={href}
      onClick={(e) => {
        e.stopPropagation();
        if (href) void openLink(href, e.currentTarget.ownerDocument);
      }}
    >
      {children}
    </button>
  );
}

const COMPONENTS = { img: MarkdownImage, a: MarkdownLink };

/**
 * @param bot 机器人卡片正文。会先把 QQ 私有方言（版本标记 / mqqapi 提及链接）翻成
 *   标准 markdown，否则 streamdown 的 rehype-harden 会把它们渲染成「[blocked]」。
 */
export const QqMarkdown = memo(function QqMarkdown({
  text,
  bot = false,
  renderLink,
  fontSizing,
}: QqMarkdownProps): ReactElement {
  const body = bot ? normalizeBotMarkdown(text) : text;
  const components = useMemo(() => {
    if (!renderLink) return COMPONENTS;
    return {
      ...COMPONENTS,
      a: function Link(props: JSX.IntrinsicElements['a']) {
        const rendered = props.href ? renderLink(props.href, props.children) : undefined;
        return rendered === undefined ? <MarkdownLink {...props} /> : rendered;
      },
    };
  }, [renderLink]);
  const rehypePlugins = useMemo<NonNullable<BlockProps['rehypePlugins']> | undefined>(
    () =>
      fontSizing && raw && sanitizeWithMark && harden
        ? [raw, sanitizeWithMark, harden, [rehypeMessageFontSize, fontSizing]]
        : undefined,
    [fontSizing],
  );
  return (
    <div className={bot ? 'qq-md weq-asst-md qq-md-bot' : 'qq-md weq-asst-md'}>
      <Streamdown
        remarkPlugins={REMARK_PLUGINS}
        plugins={PLUGINS}
        components={components}
        allowedTags={ALLOWED_TAGS}
        mode={fontSizing ? 'static' : undefined}
        rehypePlugins={rehypePlugins}
        parseIncompleteMarkdown={false}
      >
        {body}
      </Streamdown>
    </div>
  );
});
