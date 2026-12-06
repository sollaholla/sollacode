import { ipcRenderer } from "electron";
import type { DesktopPreviewAnnotationTheme } from "@t3tools/contracts";

import {
  ANNOTATION_THEME_CHANNEL,
  CANCEL_PICK_CHANNEL,
  START_PICK_CHANNEL,
} from "./GuestProtocol.ts";
import { createAnnotationSession } from "./pickPreload/annotationSession.ts";
import { installGuestListeners } from "./pickPreload/guestListeners.ts";
import type { AnnotationClassNames, AnnotationSession } from "./pickPreload/types.ts";

// Kept in PickPreload.ts because scripts/build-preview-annotation-css.mjs scans
// this file directly for Tailwind utility candidates.
const ANNOTATION_CLASSES: AnnotationClassNames = {
  label:
    "fixed z-1 max-w-70 overflow-hidden rounded-md bg-primary px-2 py-1 font-sans text-xs font-semibold text-primary-foreground shadow-md",
  button:
    "inline-flex h-7 cursor-pointer items-center justify-center rounded-md border border-transparent px-2 font-sans text-xs font-medium text-foreground outline-none hover:bg-accent disabled:pointer-events-none disabled:opacity-60",
  controlInput:
    "h-7 min-w-0 w-full appearance-none rounded-md border border-input bg-background px-2 font-mono text-xs text-foreground shadow-xs outline-none",
  fieldLabel:
    "grid min-h-7 grid-cols-[82px_minmax(0,1fr)] items-center gap-2 font-sans text-xs font-medium text-muted-foreground",
  styleSection: "grid gap-1 border-t border-border py-2",
  root: "fixed inset-0 font-sans text-foreground",
  toolbar:
    "pointer-events-auto fixed top-2.5 left-1/2 flex -translate-x-1/2 gap-0.5 rounded-lg border border-border bg-popover/95 p-1 text-popover-foreground shadow-lg backdrop-blur-xl",
  editor:
    "pointer-events-auto fixed hidden max-h-[calc(100vh-16px)] w-[min(360px,calc(100vw-16px))] flex-col overflow-hidden rounded-xl border border-border bg-popover/96 text-popover-foreground shadow-2xl backdrop-blur-xl",
  composerRow: "flex items-start gap-2 p-2",
  adjustButtonExtra:
    " h-8 w-8 shrink-0 bg-muted p-0 text-muted-foreground hover:bg-accent hover:text-accent-foreground",
  comment:
    "min-h-8 max-h-24 min-w-0 flex-1 resize-none overflow-y-hidden border-0 border-b border-b-transparent bg-transparent px-0 py-1.5 font-sans text-sm leading-5 text-foreground outline-none ring-0 placeholder:text-muted-foreground focus:border-b-primary focus:outline-none focus:ring-0",
  dragHandle:
    "hidden h-8 w-6 shrink-0 cursor-grab select-none border-0 bg-transparent p-0 font-sans text-lg font-bold leading-5 text-muted-foreground",
  submitButtonExtra:
    " h-8 shrink-0 border-primary bg-primary px-3 text-primary-foreground shadow-sm hover:bg-primary/90",
  stylePanel:
    "hidden max-h-[min(248px,calc(100vh-180px))] overflow-auto border-t border-border bg-muted/40 px-3",
  toolButtonExtra: " h-8 px-2.5 text-sm",
  toolActiveBg: "bg-primary/10",
  toolActiveText: "text-primary",
  toolInactiveText: "text-foreground",
  classesSection: "hidden gap-1.5 border-t border-border py-2",
  classesHeading: "font-sans text-[10px] font-medium uppercase tracking-wide text-muted-foreground",
  classesList: "flex flex-wrap gap-1",
  classChip:
    "max-w-36 truncate rounded border border-border/80 bg-background px-1.5 py-0.5 font-mono text-[10px] text-foreground/80",
  classMore: "px-1 py-0.5 font-mono text-[10px] text-muted-foreground",
  colorRow:
    "grid min-h-7 grid-cols-[82px_minmax(0,1fr)] items-center gap-2 font-sans text-xs font-medium text-muted-foreground",
  colorControl:
    "grid h-7 grid-cols-[22px_minmax(0,1fr)] items-center gap-1 rounded-md border border-input bg-background px-1 shadow-xs",
  colorControlActiveBorder: "border-primary",
  colorControlInactiveBorder: "border-input",
  colorTextInput:
    "min-w-0 w-full border-0 bg-transparent font-mono text-xs text-foreground outline-none",
  colorTokenBarHidden: "hidden flex-wrap gap-1 pt-1",
  colorTokenBarVisible: "flex flex-wrap gap-1 pt-1",
  colorSwatch:
    "h-4 w-4 cursor-pointer rounded-sm border border-border/80 shadow-xs transition-transform hover:scale-110",
  flexControls: "hidden gap-1",
  dimensionLabel: "grid gap-2 font-sans text-xs font-medium text-muted-foreground",
  aspectLockExtra: " bg-primary/10 text-primary",
  aspectLockedBg: "bg-primary/10",
  aspectLockedText: "text-primary",
  aspectUnlockedBg: "bg-muted",
  aspectUnlockedText: "text-muted-foreground",
};

let activeSession: AnnotationSession | null = null;
let annotationTheme: DesktopPreviewAnnotationTheme | null = null;

installGuestListeners();

function startAnnotation(): void {
  activeSession?.teardown(false);
  activeSession = createAnnotationSession({
    getTheme: () => annotationTheme,
    classes: ANNOTATION_CLASSES,
    onTeardown: () => {
      activeSession = null;
    },
  });
}

ipcRenderer.on(START_PICK_CHANNEL, (_event, theme: DesktopPreviewAnnotationTheme | undefined) => {
  if (theme) annotationTheme = theme;
  startAnnotation();
});
ipcRenderer.on(ANNOTATION_THEME_CHANNEL, (_event, theme: DesktopPreviewAnnotationTheme) => {
  annotationTheme = theme;
  activeSession?.applyTheme(theme);
});
ipcRenderer.on(CANCEL_PICK_CHANNEL, () => activeSession?.teardown(false));
