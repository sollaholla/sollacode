export const isMarkdownPreviewFile = (path: string): boolean => /\.(?:md|mdx)$/i.test(path);

/**
 * Whether Markdown files open formatted. A preference across files, kept on
 * the device. Renamed when the default flipped to rendered (2026-12-05), so a
 * device that never chose keeps the new default instead of an old `false`.
 */
export const RENDER_MARKDOWN_STORAGE_KEY = "t3code.renderMarkdown.v2";
export const DEFAULT_RENDER_MARKDOWN = true;

export function setMarkdownTaskChecked(
  markdown: string,
  markerOffset: number,
  checked: boolean,
): string {
  if (
    markerOffset < 0 ||
    markdown[markerOffset] !== "[" ||
    !/[ xX]/.test(markdown[markerOffset + 1] ?? "") ||
    markdown[markerOffset + 2] !== "]"
  ) {
    return markdown;
  }

  return `${markdown.slice(0, markerOffset + 1)}${checked ? "x" : " "}${markdown.slice(markerOffset + 2)}`;
}
