import { useAtomValue } from "@effect/atom-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useReducer,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

import { onOpenCommandPalette } from "../commandPaletteBus";
import { ComposerHandleContext } from "../composerHandleContext";
import { useRouteThreadTarget } from "../hooks/useRouteThreadTarget";
import { resolveShortcutCommand } from "../keybindings";
import { isPreviewFocused } from "../lib/previewFocus";
import { isTerminalFocused } from "../lib/terminalFocus";
import { selectVisibleRightPanelSurfaces, useRightPanelStore } from "../rightPanelStore";
import { primaryServerKeybindingsAtom } from "../state/server";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import type { ChatComposerHandle } from "./chat/ChatComposer";
import {
  handleChatLocalSearchCaptureKeyDown,
  handleChatLocalSearchKeyDown,
} from "./chat/search/chatLocalSearchRegistry";
import { reduceCommandPaletteUiState, type SearchOverlayMode } from "./CommandPalette.logic";
import { useModalEscapeDismiss, useModalFocusTrap, useModalInertBackground } from "./ui/modalInert";

const LazyCommandPaletteOverlay = lazy(() =>
  import("./CommandPalette").then((module) => ({ default: module.CommandPaletteOverlay })),
);

const OVERLAY_MODE_BY_COMMAND = {
  "commandPalette.toggle": "command",
  "filePicker.toggle": "files",
  "projectSearch.toggle": "content",
} as const satisfies Partial<Record<string, SearchOverlayMode>>;

function overlayModeForCommand(command: string | null): SearchOverlayMode | null {
  if (command === null) return null;
  return command in OVERLAY_MODE_BY_COMMAND
    ? OVERLAY_MODE_BY_COMMAND[command as keyof typeof OVERLAY_MODE_BY_COMMAND]
    : null;
}

function CommandPaletteInertBridge() {
  useModalInertBackground();
  return null;
}

function CommandPaletteLoadingFallback({ onDismiss }: { readonly onDismiss: () => void }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalInertBackground();
  useModalFocusTrap(dialogRef);
  useModalEscapeDismiss(dialogRef, onDismiss, true);

  const content = (
    <div
      ref={dialogRef}
      aria-label="Command palette"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-start justify-center px-4 pt-[max(--spacing(4),10vh)] outline-none"
      data-command-palette="true"
      role="dialog"
      tabIndex={-1}
    >
      <button
        aria-label="Close command palette"
        className="absolute inset-0 bg-black/20 backdrop-blur-[2px]"
        onClick={onDismiss}
        type="button"
      />
      <div className="relative w-full max-w-xl rounded-2xl border border-border bg-popover px-4 py-3 text-sm text-muted-foreground shadow-2xl">
        Loading commands…
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}

function captureActiveFocusOutsidePalette(ref: RefObject<HTMLElement | null>) {
  const target = document.activeElement;
  if (
    target instanceof HTMLElement &&
    target !== document.body &&
    target !== document.documentElement &&
    target.closest('[data-command-palette="true"]') === null
  ) {
    ref.current = target;
  }
}

/**
 * Keeps shortcut and event handling in the startup bundle while deferring the
 * large palette implementation until the user first opens it.
 */
export function CommandPaletteLoader({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reduceCommandPaletteUiState, {
    open: false,
    mode: "command",
    openIntent: null,
  });
  const [hasLoadedPalette, markPaletteLoaded] = useReducer(() => true, false);
  const composerHandleRef = useRef<ChatComposerHandle | null>(null);
  const lastFocusedBeforeOpenRef = useRef<HTMLElement | null>(null);
  const openRef = useRef(state.open);
  openRef.current = state.open;
  const setOpen = useCallback((open: boolean) => dispatch({ _tag: "SetOpen", open }), []);
  const toggleMode = useCallback(
    (mode: SearchOverlayMode) => dispatch({ _tag: "ToggleMode", mode }),
    [],
  );
  const openAddProject = useCallback(() => dispatch({ _tag: "OpenAddProject" }), []);
  const openNewThreadIn = useCallback(() => dispatch({ _tag: "OpenNewThreadIn" }), []);
  const clearOpenIntent = useCallback(() => dispatch({ _tag: "ClearOpenIntent" }), []);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const routeTarget = useRouteThreadTarget();
  const routeThreadRef = routeTarget?.kind === "server" ? routeTarget.threadRef : null;
  const terminalOpen = useTerminalUiStateStore((storeState) =>
    routeThreadRef
      ? selectThreadTerminalUiState(storeState.terminalUiStateByThreadKey, routeThreadRef)
          .mainSurface === "terminal"
      : false,
  );
  const previewOpen = useRightPanelStore((storeState) =>
    routeThreadRef
      ? selectVisibleRightPanelSurfaces(storeState.byThreadKey, routeThreadRef).some(
          (surface) => surface.kind === "preview",
        )
      : false,
  );

  useEffect(() => {
    if (!state.open || state.mode === "command") return;
    const onEscapeKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      toggleMode("command");
    };
    window.addEventListener("keydown", onEscapeKeyDown, true);
    return () => window.removeEventListener("keydown", onEscapeKeyDown, true);
  }, [state.mode, state.open, toggleMode]);

  useEffect(() => {
    if (state.open) return;
    const recordFocus = (target: EventTarget | null) => {
      if (openRef.current) return;
      if (
        target instanceof HTMLElement &&
        target !== document.body &&
        target !== document.documentElement &&
        target.closest('[data-command-palette="true"]') === null
      ) {
        lastFocusedBeforeOpenRef.current = target;
      }
    };
    recordFocus(document.activeElement);
    const onFocusIn = (event: FocusEvent) => recordFocus(event.target);
    document.addEventListener("focusin", onFocusIn, true);
    return () => document.removeEventListener("focusin", onFocusIn, true);
  }, [state.open]);

  useEffect(() => {
    const onCaptureKeyDown = (event: globalThis.KeyboardEvent) => {
      if (openRef.current) return;
      handleChatLocalSearchCaptureKeyDown(event, keybindings);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (!openRef.current && handleChatLocalSearchKeyDown(event, keybindings)) {
        return;
      }
      const command = resolveShortcutCommand(event, keybindings, {
        context: {
          terminalFocus: isTerminalFocused(),
          terminalOpen,
          previewFocus: isPreviewFocused(),
          previewOpen,
        },
      });
      const mode = overlayModeForCommand(command);
      if (mode === null) return;
      event.preventDefault();
      event.stopPropagation();
      if (!state.open) {
        captureActiveFocusOutsidePalette(lastFocusedBeforeOpenRef);
      }
      markPaletteLoaded();
      toggleMode(mode);
    };
    window.addEventListener("keydown", onCaptureKeyDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onCaptureKeyDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [keybindings, previewOpen, state.open, terminalOpen, toggleMode]);

  useEffect(
    () =>
      onOpenCommandPalette((detail) => {
        if (!state.open) {
          captureActiveFocusOutsidePalette(lastFocusedBeforeOpenRef);
        }
        markPaletteLoaded();
        if (detail.open === "new-thread-in") {
          openNewThreadIn();
        } else if (detail.open === "add-project") {
          openAddProject();
        } else {
          setOpen(true);
        }
      }),
    [openAddProject, openNewThreadIn, setOpen, state.open],
  );

  return (
    <ComposerHandleContext value={composerHandleRef}>
      {children}
      {state.open ? <CommandPaletteInertBridge /> : null}
      {hasLoadedPalette ? (
        <Suspense
          fallback={
            state.open ? <CommandPaletteLoadingFallback onDismiss={() => setOpen(false)} /> : null
          }
        >
          <LazyCommandPaletteOverlay
            clearOpenIntent={clearOpenIntent}
            mode={state.mode}
            open={state.open}
            openIntent={state.openIntent}
            restoreFocusRef={lastFocusedBeforeOpenRef}
            setOpen={setOpen}
            toggleMode={toggleMode}
          />
        </Suspense>
      ) : null}
    </ComposerHandleContext>
  );
}
