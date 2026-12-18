import type { DesktopPreviewAnnotationTheme } from "@t3tools/contracts";

export const OVERLAY_ATTRIBUTE = "data-t3code-annotation-ui";
export const INPUT_LAYER_ATTRIBUTE = "data-t3code-annotation-input";
export const Z_INDEX_OVERLAY = 2147483646;
export const PRIMARY = "var(--t3-primary)";
export const PRIMARY_FILL = "color-mix(in srgb, var(--t3-primary) 10%, transparent)";
export const MAX_MARQUEE_ELEMENTS = 20;
export const CONTENT_LAYER_Z_INDEX = 1;
export const CHROME_LAYER_Z_INDEX = 10;

export type AnnotationTool = "select" | "marquee" | "draw" | "erase";

export interface SelectedElement {
  id: string;
  element: Element;
  outline: HTMLDivElement;
  label: HTMLDivElement;
  baselineStyles: Map<string, string>;
}

export interface AnnotationSession {
  teardown: (notifyMain: boolean) => void;
  applyTheme: (theme: DesktopPreviewAnnotationTheme) => void;
}

export interface AnnotationClassNames {
  readonly label: string;
  readonly button: string;
  readonly controlInput: string;
  readonly fieldLabel: string;
  readonly styleSection: string;
  readonly root: string;
  readonly toolbar: string;
  readonly editor: string;
  readonly composerRow: string;
  readonly adjustButtonExtra: string;
  readonly comment: string;
  readonly dragHandle: string;
  readonly submitButtonExtra: string;
  readonly stylePanel: string;
  readonly toolButtonExtra: string;
  readonly toolActiveBg: string;
  readonly toolActiveText: string;
  readonly toolInactiveText: string;
  readonly classesSection: string;
  readonly classesHeading: string;
  readonly classesList: string;
  readonly classChip: string;
  readonly classMore: string;
  readonly colorRow: string;
  readonly colorControl: string;
  readonly colorControlActiveBorder: string;
  readonly colorControlInactiveBorder: string;
  readonly colorTextInput: string;
  readonly colorTokenBarHidden: string;
  readonly colorTokenBarVisible: string;
  readonly colorSwatch: string;
  readonly flexControls: string;
  readonly dimensionLabel: string;
  readonly aspectLockExtra: string;
  readonly aspectLockedBg: string;
  readonly aspectLockedText: string;
  readonly aspectUnlockedBg: string;
  readonly aspectUnlockedText: string;
}

let idSequence = 0;

export const nextId = (prefix: string): string => {
  idSequence += 1;
  return `${prefix}_${idSequence.toString(36)}`;
};
