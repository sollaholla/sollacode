export type CodeSurfaceLayoutMode = "desktop" | "mobile-portrait";

export const CODE_MOBILE_VIEWPORT_MAX_WIDTH = 640;
export const CODE_MOBILE_CONTAINER_MAX_WIDTH = 540;

export interface CodeMobileAccessoryKey {
  readonly label: string;
  readonly insert: string;
  readonly ariaLabel: string;
}

export const CODE_MOBILE_ACCESSORY_KEYS: ReadonlyArray<CodeMobileAccessoryKey> = [
  { label: "{", insert: "{", ariaLabel: "Insert opening brace" },
  { label: "}", insert: "}", ariaLabel: "Insert closing brace" },
  { label: "(", insert: "(", ariaLabel: "Insert opening parenthesis" },
  { label: ")", insert: ")", ariaLabel: "Insert closing parenthesis" },
  { label: "[", insert: "[", ariaLabel: "Insert opening bracket" },
  { label: "]", insert: "]", ariaLabel: "Insert closing bracket" },
  { label: "=>", insert: " => ", ariaLabel: "Insert arrow operator" },
  { label: ";", insert: ";", ariaLabel: "Insert semicolon" },
  { label: ":", insert: ":", ariaLabel: "Insert colon" },
  { label: '"', insert: '"', ariaLabel: "Insert double quote" },
  { label: "'", insert: "'", ariaLabel: "Insert single quote" },
  { label: "`", insert: "`", ariaLabel: "Insert backtick" },
  { label: "/", insert: "/", ariaLabel: "Insert forward slash" },
  { label: "_", insert: "_", ariaLabel: "Insert underscore" },
  { label: "=", insert: "=", ariaLabel: "Insert equals sign" },
];

/**
 * Resolves layout strictly from width (never height/orientation) so virtual
 * keyboards under `interactive-widget=resizes-content` cannot flip between
 * mobile and desktop modes and unmount the editor.
 */
export function resolveCodeSurfaceLayoutMode(input: {
  readonly isNarrowViewport: boolean;
  readonly containerWidth: number | null;
}): CodeSurfaceLayoutMode {
  if (input.isNarrowViewport) {
    return "mobile-portrait";
  }
  if (
    input.containerWidth !== null &&
    input.containerWidth > 0 &&
    input.containerWidth < CODE_MOBILE_CONTAINER_MAX_WIDTH
  ) {
    return "mobile-portrait";
  }
  return "desktop";
}

export function resolveEffectiveCodeWordWrap(input: {
  readonly layoutMode: CodeSurfaceLayoutMode;
  readonly userOverride: boolean | null;
}): boolean {
  if (input.userOverride !== null) {
    return input.userOverride;
  }
  return input.layoutMode === "mobile-portrait";
}

export function resolveEffectiveBlameEnabled(input: {
  readonly layoutMode: CodeSurfaceLayoutMode;
  readonly blameEnabled: boolean;
  readonly mobileBlameOverride: boolean | null;
}): boolean {
  if (input.layoutMode === "desktop") {
    return input.blameEnabled;
  }
  return input.mobileBlameOverride ?? false;
}

/**
 * Computes how much of the Code pane's bottom edge is covered by the touch
 * virtual keyboard, measured against the pane's actual bounding rect so
 * outer safe-area padding (`pb-safe`) is never double-counted.
 */
export function computeMobileKeyboardInset(input: {
  readonly paneBottom: number;
  readonly paneTop: number;
  readonly visualViewportHeight: number;
  readonly visualViewportOffsetTop: number;
  readonly visualViewportScale?: number;
  readonly hasFocusWithin: boolean;
  readonly isTouch: boolean;
}): number {
  if (!input.isTouch || !input.hasFocusWithin) {
    return 0;
  }
  if (input.visualViewportScale !== undefined && input.visualViewportScale > 1.05) {
    return 0;
  }
  if (
    !Number.isFinite(input.paneBottom) ||
    !Number.isFinite(input.paneTop) ||
    !Number.isFinite(input.visualViewportHeight) ||
    !Number.isFinite(input.visualViewportOffsetTop)
  ) {
    return 0;
  }
  const viewportBottom = input.visualViewportOffsetTop + input.visualViewportHeight;
  const raw = input.paneBottom - viewportBottom;
  // Ignore tiny browser toolbar oscillation (< 60px) and clamp so pane keeps usable height.
  if (raw < 60) {
    return 0;
  }
  const maxInset = Math.max(0, input.paneBottom - input.paneTop - 120);
  return Math.round(Math.min(raw, maxInset));
}
