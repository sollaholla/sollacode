import { type ReactNode, useEffect, useRef } from "react";

import { RIGHT_PANEL_SHEET_CLASS_NAME } from "../rightPanelLayout";
import {
  focusElementIfAvailable,
  isActiveFocusInDocumentContent,
  restoreFocusWhenBackgroundInteractive,
  syncAriaHiddenInert,
} from "./ui/modalInert";
import { useOptionalSidebar } from "./ui/sidebar";
import { Sheet, SheetPopup, SheetTitle } from "./ui/sheet";
import { useLatestRef, useIsomorphicLayoutEffect } from "~/hooks/useLatestRef";

interface RecordedTrigger {
  readonly element: HTMLElement | null;
  readonly fromLayoutControls: boolean;
  readonly ariaLabel: string | null;
}

const KEYBOARD_OPEN_WINDOW_MS = 400;

function findRemountedLayoutControlTrigger(recorded: RecordedTrigger): HTMLElement | null {
  if (!recorded.fromLayoutControls) return null;
  const buttons = document.querySelectorAll<HTMLElement>(
    "[data-right-panel-layout-controls] button",
  );
  if (recorded.ariaLabel !== null) {
    for (const button of buttons) {
      if (button.getAttribute("aria-label") === recorded.ariaLabel) {
        return button;
      }
    }
  }
  return buttons[0] ?? null;
}

function findVisibleRightPanelTrigger(): HTMLElement | null {
  const candidates = document.querySelectorAll<HTMLElement>(
    '[data-right-panel-layout-controls] button:not([disabled]), button[aria-label="Toggle right panel"]:not([disabled]), button[aria-label="Panel"]:not([disabled])',
  );
  for (const candidate of candidates) {
    const rect = candidate.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) {
      return candidate;
    }
  }
  return null;
}

export function RightPanelSheet(props: {
  children: ReactNode;
  open: boolean;
  onClose: () => void;
}) {
  const popupRef = useRef<HTMLDivElement>(null);
  const sidebar = useOptionalSidebar();
  const openMobile = sidebar?.openMobile ?? false;
  const prevOpenMobileRef = useRef(openMobile);
  const onCloseRef = useLatestRef(props.onClose);
  const wasOpenRef = useRef(props.open);
  const lastKeyboardAtRef = useRef(0);
  const cleanupFocusRestoreRef = useRef<(() => void) | null>(null);
  const lastTriggerRef = useRef<RecordedTrigger>({
    element: null,
    fromLayoutControls: false,
    ariaLabel: null,
  });

  // Track the invoking control and input modality while the sheet is closed so
  // keyboard opens focus the first tab and Escape restores focus even when
  // `panelLayoutControls` unmounts while the sheet is open.
  useEffect(() => {
    if (props.open) return;
    const recordFocus = (target: EventTarget | null) => {
      if (
        target instanceof HTMLElement &&
        target !== document.body &&
        target !== document.documentElement &&
        target.closest('[data-slot="sheet-popup"]') === null
      ) {
        lastTriggerRef.current = {
          element: target,
          fromLayoutControls: target.closest("[data-right-panel-layout-controls]") !== null,
          ariaLabel: target.getAttribute("aria-label"),
        };
      }
    };
    const onFocusIn = (event: FocusEvent) => recordFocus(event.target);
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Shift" ||
        event.key === "Control" ||
        event.key === "Alt" ||
        event.key === "Meta"
      ) {
        return;
      }
      lastKeyboardAtRef.current = performance.now();
    };
    const onPointerDown = () => {
      lastKeyboardAtRef.current = 0;
    };
    recordFocus(document.activeElement);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [props.open]);

  // Never stack two full-screen mobile sheets: opening the navigation drawer
  // dismisses the workspace panel sheet first.
  useEffect(() => {
    const openedSidebar = !prevOpenMobileRef.current && openMobile;
    prevOpenMobileRef.current = openMobile;
    if (openedSidebar && props.open) {
      onCloseRef.current();
    }
  }, [openMobile, props.open]);

  const restoreFocusRef = useRef<() => boolean>(() => false);
  useIsomorphicLayoutEffect(() => {
    restoreFocusRef.current = () => {
      if (openMobile) return true;
      syncAriaHiddenInert();
      if (isActiveFocusInDocumentContent()) return true;

      const otherOpenDialog = Array.from(
        document.querySelectorAll<HTMLElement>(
          '[role="dialog"]:not([data-closed]):not([data-ending-style]):not([data-controlled-open="false"]), [role="alertdialog"]:not([data-closed]):not([data-ending-style]):not([data-controlled-open="false"])',
        ),
      ).some((dialog) => dialog !== popupRef.current);
      if (otherOpenDialog) {
        return true;
      }

      const appRoot = document.getElementById("root");
      if (appRoot && (appRoot.inert || appRoot.getAttribute("aria-hidden") === "true")) {
        return false;
      }

      const recorded = lastTriggerRef.current;
      if (focusElementIfAvailable(recorded.element)) return true;
      if (focusElementIfAvailable(findRemountedLayoutControlTrigger(recorded))) return true;
      if (focusElementIfAvailable(findVisibleRightPanelTrigger())) return true;

      const fallbackCandidates = document.querySelectorAll<HTMLElement>(
        "main button:not([disabled]), main a[href], button:not([disabled])",
      );
      for (const candidate of fallbackCandidates) {
        if (focusElementIfAvailable(candidate)) return true;
      }
      return false;
    };
  });

  // Restore focus deterministically after the sheet begins closing (including
  // when mounted initially open with no recorded trigger) once `#root` unlocks.
  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = props.open;
    if (props.open) {
      cleanupFocusRestoreRef.current?.();
      cleanupFocusRestoreRef.current = null;
      return;
    }
    if (!wasOpen || openMobile) return;

    cleanupFocusRestoreRef.current?.();
    cleanupFocusRestoreRef.current = restoreFocusWhenBackgroundInteractive(() =>
      restoreFocusRef.current(),
    );
    return () => {
      cleanupFocusRestoreRef.current?.();
      cleanupFocusRestoreRef.current = null;
    };
  }, [openMobile, props.open]);

  return (
    <Sheet
      open={props.open}
      onOpenChange={(open) => {
        if (!open) {
          props.onClose();
        }
      }}
      onOpenChangeComplete={(open) => {
        if (!open) {
          restoreFocusRef.current();
        }
      }}
    >
      <SheetPopup
        ref={popupRef}
        data-controlled-open={props.open ? "true" : "false"}
        aria-label="Workspace panel"
        // Keyboard opens focus the active tab (avoiding landing on a tab's
        // close button). Pointer/notification opens focus the sheet itself so
        // focus stays inside without lighting up a tab tooltip.
        initialFocus={(openType) => {
          const isKeyboardOpen =
            openType === "keyboard" ||
            performance.now() - lastKeyboardAtRef.current < KEYBOARD_OPEN_WINDOW_MS;
          if (!isKeyboardOpen) return popupRef.current;
          return (
            popupRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ??
            true
          );
        }}
        // Restored deterministically in `restoreFocusRef` above after
        // `syncAriaHiddenInert()` and `panelLayoutControls` remount.
        finalFocus={() => false}
        side="right"
        showCloseButton={false}
        className={RIGHT_PANEL_SHEET_CLASS_NAME}
      >
        <SheetTitle className="sr-only">Workspace panel</SheetTitle>
        {props.children}
      </SheetPopup>
    </Sheet>
  );
}
