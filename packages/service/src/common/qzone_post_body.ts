/** QQ 可以用不同长度的标记表示同一条提及或表情。 */
export function qzonePostBodyLength(content: string): number {
  return content
    .replace(/@\{uin:[1-9]\d{4,19},nick:[^}]*\}|\[em\]e\d+\[\/em\]/g, '\uFFFC')
    .replace(/\r\n/g, '\n')
    .trim().length;
}

export function qzonePostBodyHasMore(
  detail: { contentHasMore: boolean | null; contentComplete: boolean },
  hasShorterBody: boolean,
): boolean | null {
  // 缺字段推导出的「无后续」与已读正文冲突时，保留未知状态。
  return detail.contentHasMore === false && !detail.contentComplete && hasShorterBody
    ? null
    : detail.contentHasMore;
}
