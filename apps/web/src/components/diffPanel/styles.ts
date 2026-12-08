import type { FileDiffMetadata } from "@pierre/diffs/types";
import type { EnvironmentId } from "@t3tools/contracts";

export type DiffThemeType = "light" | "dark";

export const AUTOMATIC_BASE_REF = "__automatic_base_ref__";

export interface CollapsedDiffFilesState {
  readonly scopeKey: string | null;
  readonly fileKeys: ReadonlySet<string>;
}

export const EMPTY_COLLAPSED_DIFF_FILE_KEYS: ReadonlySet<string> = new Set();

export interface PendingDiscardTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly workspaceCwd: string | undefined;
  readonly repositoryRoot: string | undefined;
  readonly filePath: string;
  readonly previousPath?: string;
  readonly fileType: FileDiffMetadata["type"];
}

export type PendingScrollTarget =
  | { readonly kind: "item"; readonly fileKey: string; readonly nonce: number }
  | {
      readonly kind: "line";
      readonly fileKey: string;
      readonly lineNumber: number;
      readonly side: "additions" | "deletions";
      readonly nonce: number;
    };

/**
 * Shared WCAG AA foreground and tinted row overrides for every Pierre Shadow
 * DOM diff surface (DiffPanel, inline work diffs, and review-comment diffs).
 * Keeps addition/deletion stats (`[data-additions-count]`, `[data-deletions-count]`)
 * and gutter line numbers (`[data-line-number-content]`) at >= 4.5:1 across
 * light and dark themes.
 */
export const SHARED_DIFF_CONTRAST_UNSAFE_CSS = `
:host,
[data-diffs-header],
[data-diff],
[data-file],
[data-error-wrapper],
[data-virtualizer-buffer] {
  --diffs-fg: var(--foreground) !important;
  --diffs-light: var(--foreground) !important;
  --diffs-dark: var(--foreground) !important;
  --diffs-bg: color-mix(in srgb, var(--card) 90%, var(--background)) !important;
  --diffs-light-bg: color-mix(in srgb, var(--card) 90%, var(--background)) !important;
  --diffs-dark-bg: color-mix(in srgb, var(--card) 90%, var(--background)) !important;
  --diffs-token-light-bg: transparent;
  --diffs-token-dark-bg: transparent;

  --diffs-fg-number: var(--muted-foreground) !important;
  --diffs-fg-number-override: var(--muted-foreground) !important;
  --diffs-addition-base: var(--success-foreground) !important;
  --diffs-deletion-base: var(--destructive-foreground) !important;
  --diffs-modified-base: var(--info-foreground) !important;
  --diffs-addition-color-override: var(--success-foreground) !important;
  --diffs-deletion-color-override: var(--destructive-foreground) !important;
  --diffs-fg-number-addition-override: var(--success-foreground) !important;
  --diffs-fg-number-deletion-override: var(--destructive-foreground) !important;

  --diffs-bg-context-override: color-mix(in srgb, var(--background) 97%, var(--foreground));
  --diffs-bg-hover-override: color-mix(in srgb, var(--background) 94%, var(--foreground));
  --diffs-bg-separator-override: color-mix(in srgb, var(--background) 95%, var(--foreground));
  --diffs-bg-buffer-override: color-mix(in srgb, var(--background) 90%, var(--foreground));

  --diffs-bg-addition-override: color-mix(in srgb, var(--background) 92%, var(--success));
  --diffs-bg-addition-number-override: color-mix(in srgb, var(--background) 90%, var(--success));
  --diffs-bg-addition-hover-override: color-mix(in srgb, var(--background) 85%, var(--success));
  --diffs-bg-addition-emphasis-override: color-mix(in srgb, var(--background) 80%, var(--success));

  --diffs-bg-deletion-override: color-mix(in srgb, var(--background) 92%, var(--destructive));
  --diffs-bg-deletion-number-override: color-mix(in srgb, var(--background) 90%, var(--destructive));
  --diffs-bg-deletion-hover-override: color-mix(in srgb, var(--background) 85%, var(--destructive));
  --diffs-bg-deletion-emphasis-override: color-mix(
    in srgb,
    var(--background) 80%,
    var(--destructive)
  );
}

[data-diffs-header] [data-additions-count] {
  color: var(--success-foreground) !important;
}

[data-diffs-header] [data-deletions-count] {
  color: var(--destructive-foreground) !important;
}
`;

export const DIFF_PANEL_UNSAFE_CSS = `
${SHARED_DIFF_CONTRAST_UNSAFE_CSS}
[data-diffs-header],
[data-diff],
[data-file],
[data-error-wrapper],
[data-virtualizer-buffer] {
  --diffs-header-font-family: var(--font-sans) !important;
  --diffs-font-family: var(--font-mono) !important;
  background-color: var(--diffs-bg) !important;
}

[data-file-info] {
  background-color: color-mix(in srgb, var(--card) 94%, var(--foreground)) !important;
  border-block-color: var(--border) !important;
  color: var(--foreground) !important;
}

[data-diffs-header] {
  position: sticky !important;
  top: 0;
  z-index: 4;
  background-color: color-mix(in srgb, var(--card) 94%, var(--foreground)) !important;
  border-bottom: 1px solid var(--border) !important;
  align-items: center !important;
  font-family: var(--font-sans) !important;
  font-size: 12px !important;
  line-height: 1 !important;
  min-height: 32px !important;
  padding-block: 6px !important;
}

[data-diffs-header] [data-header-content] {
  align-items: center !important;
  line-height: 1 !important;
}

[data-diffs-header] [data-metadata] {
  align-items: center !important;
  line-height: 1 !important;
  font-variant-numeric: tabular-nums;
}

[data-diffs-header] [data-additions-count],
[data-diffs-header] [data-deletions-count] {
  font-family: var(--font-mono) !important;
  font-size: 11px !important;
  font-variant-numeric: tabular-nums;
  line-height: 1 !important;
}

[data-diffs-header] [data-change-icon],
[data-diffs-header] [data-rename-icon] {
  display: block;
  flex-shrink: 0;
}

[data-title] {
  cursor: pointer;
  transition:
    color 120ms ease,
    text-decoration-color 120ms ease;
  text-decoration: underline;
  text-decoration-color: transparent;
  text-underline-offset: 2px;
  font-family: var(--font-sans) !important;
}

[data-title]:hover {
  color: color-mix(in srgb, var(--foreground) 84%, var(--primary)) !important;
  text-decoration-color: currentColor;
}
`;
