import {
  SelectableMarkdownText as T3SelectableMarkdownText,
  type SelectableMarkdownTextProps,
} from "@t3tools/mobile-markdown-text/renderer";

import { highlightCodeSnippet } from "../features/review/shikiReviewHighlighter";

type MobileSelectableMarkdownTextProps = Omit<SelectableMarkdownTextProps, "highlightCode"> & {
  /** Skip syntax coloring (e.g. inside colored user bubbles where white text is required). */
  readonly disableCodeHighlighting?: boolean;
};

export type {
  NativeMarkdownTextStyle,
  SelectableMarkdownSkill,
} from "@t3tools/mobile-markdown-text/types";

export function hasNativeSelectableMarkdownText(): boolean {
  return true;
}

export function SelectableMarkdownText({
  disableCodeHighlighting = false,
  ...props
}: MobileSelectableMarkdownTextProps) {
  return (
    <T3SelectableMarkdownText
      {...props}
      highlightCode={disableCodeHighlighting ? undefined : highlightCodeSnippet}
    />
  );
}
