export type ResponsiveSidebarState = "expanded" | "collapsed";

export function resolveSidebarState(input: {
  isMobile: boolean;
  open: boolean;
  openMobile: boolean;
}): ResponsiveSidebarState {
  return (input.isMobile ? input.openMobile : input.open) ? "expanded" : "collapsed";
}

/**
 * How long after opening the mobile sheet a dismissal is treated as the
 * opening gesture cancelling itself.
 *
 * No one opens a sheet and deliberately closes it inside a quarter second, so
 * suppressing that window costs the user nothing.
 */
export const SHEET_OPEN_DISMISS_GUARD_MS = 250;

/**
 * Whether a request to close the mobile sidebar is really the tap that opened
 * it, arriving late.
 *
 * The trigger button is not a `SheetTrigger` — it lives elsewhere in the tree
 * and flips the state directly — so the Base UI dialog holds no reference to
 * it and counts a press on it as an *outside* press, which dismisses. On a
 * touch screen the tap that opens the sheet can still produce a trailing
 * compatibility mouse event after the dialog has mounted, and the sheet closes
 * itself the instant it opens. Reported as: the sidebar appears to animate,
 * then does not open until you tap a second time.
 */
export function shouldIgnoreSheetDismiss(input: {
  /** 0 when the sheet has never been opened. */
  readonly openedAtMs: number;
  readonly nowMs: number;
}): boolean {
  if (input.openedAtMs === 0) return false;
  const elapsed = input.nowMs - input.openedAtMs;
  // A clock that moved backwards must not wedge the sheet open.
  if (elapsed < 0) return false;
  return elapsed < SHEET_OPEN_DISMISS_GUARD_MS;
}

/**
 * Fallback ceiling for yielding to the mobile sidebar's close transition before
 * starting route navigation (e.g. if animation frames are paused in a background
 * tab).
 */
export const MOBILE_SIDEBAR_NAVIGATE_FALLBACK_MS = 80;

let cancelPendingMobileSidebarNavigation: (() => void) | null = null;

function prefersReducedMotionMedia(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Closes the mobile sidebar and yields two animation frames so the browser
 * commits and promotes the sheet's fold-back transition onto the compositor
 * before React begins mounting the next route. On desktop or with reduced
 * motion, navigation runs synchronously.
 */
export function navigateAfterMobileSidebarClose(input: {
  readonly isMobile: boolean;
  readonly closeMobileSidebar: () => void;
  readonly navigate: () => void;
  readonly startTransition?: (callback: () => void) => void;
  readonly reducedMotion?: boolean;
}): void {
  cancelPendingMobileSidebarNavigation?.();
  cancelPendingMobileSidebarNavigation = null;

  if (!input.isMobile) {
    input.navigate();
    return;
  }

  input.closeMobileSidebar();

  const reducedMotion = input.reducedMotion ?? prefersReducedMotionMedia();
  if (reducedMotion || typeof globalThis.requestAnimationFrame !== "function") {
    input.navigate();
    return;
  }

  let finished = false;
  let firstFrame: number | null = null;
  let secondFrame: number | null = null;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

  const cleanup = () => {
    if (firstFrame !== null) {
      globalThis.cancelAnimationFrame(firstFrame);
      firstFrame = null;
    }
    if (secondFrame !== null) {
      globalThis.cancelAnimationFrame(secondFrame);
      secondFrame = null;
    }
    if (fallbackTimer !== null) {
      globalThis.clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    if (cancelPendingMobileSidebarNavigation === cancel) {
      cancelPendingMobileSidebarNavigation = null;
    }
  };

  const cancel = () => {
    if (finished) return;
    finished = true;
    cleanup();
  };

  const run = () => {
    if (finished) return;
    finished = true;
    cleanup();
    if (input.startTransition) {
      input.startTransition(input.navigate);
    } else {
      input.navigate();
    }
  };

  cancelPendingMobileSidebarNavigation = cancel;
  fallbackTimer = globalThis.setTimeout(run, MOBILE_SIDEBAR_NAVIGATE_FALLBACK_MS);
  firstFrame = globalThis.requestAnimationFrame(() => {
    firstFrame = null;
    secondFrame = globalThis.requestAnimationFrame(() => {
      secondFrame = null;
      run();
    });
  });
}
