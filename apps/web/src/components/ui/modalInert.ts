import { useEffect } from "react";

const FOCUSABLE_SELECTOR =
  'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"]), [tabindex="-1"]';

let activeModalHooks = 0;
let bodyObserver: MutationObserver | null = null;
let scheduledRafId: number | null = null;
const inertManagedElements = new Set<HTMLElement>();

function isVisibleElement(el: HTMLElement): boolean {
  const style = getComputedStyle(el);
  return (
    style.display !== "none" &&
    style.visibility !== "hidden" &&
    el.getBoundingClientRect().width > 0
  );
}

/**
 * Mirrors `inert` onto subtrees (and leaf interactive nodes) that Base UI marks
 * `aria-hidden="true"` while a modal dialog/sheet is open, preventing hidden
 * background controls — including lower stacked dialogs — from remaining
 * keyboard-focusable or leaking into assistive-tech focus trees.
 */
export function syncAriaHiddenInert(): void {
  if (typeof document === "undefined" || !document.body) return;
  const openDialogs = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]')).filter(
    (dialog) => dialog.closest('[aria-hidden="true"]') === null && isVisibleElement(dialog),
  );
  if (openDialogs.length === 0) {
    clearManagedInert();
    return;
  }

  // Exempt only the topmost active modal dialog so stacked background dialogs
  // (e.g., a sheet behind a mobile drawer) can be made inert cleanly.
  const activeDialog = openDialogs[openDialogs.length - 1]!;
  const nextTargets = new Set<HTMLElement>();

  for (const el of Array.from(document.querySelectorAll<HTMLElement>('[aria-hidden="true"]'))) {
    if (activeDialog.contains(el) || el.contains(activeDialog)) {
      continue;
    }
    // Only mark the highest aria-hidden ancestor outside the active dialog.
    const hiddenParent = el.parentElement?.closest<HTMLElement>('[aria-hidden="true"]');
    if (
      hiddenParent !== null &&
      hiddenParent !== undefined &&
      !hiddenParent.contains(activeDialog)
    ) {
      continue;
    }
    if (el.matches(FOCUSABLE_SELECTOR) || el.querySelector(FOCUSABLE_SELECTOR) !== null) {
      nextTargets.add(el);
    }
  }

  for (const el of nextTargets) {
    if (!el.inert) {
      el.inert = true;
      inertManagedElements.add(el);
    }
  }
  for (const el of Array.from(inertManagedElements)) {
    if (!nextTargets.has(el)) {
      el.inert = false;
      inertManagedElements.delete(el);
    }
  }
}

function scheduleSyncAriaHiddenInert(): void {
  if (scheduledRafId !== null) return;
  if (typeof requestAnimationFrame === "function") {
    scheduledRafId = requestAnimationFrame(() => {
      scheduledRafId = null;
      syncAriaHiddenInert();
    });
  } else {
    syncAriaHiddenInert();
  }
}

function clearManagedInert(): void {
  if (scheduledRafId !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(scheduledRafId);
    scheduledRafId = null;
  }
  for (const element of inertManagedElements) {
    element.inert = false;
  }
  inertManagedElements.clear();
}

export function useModalInertBackground(): void {
  useEffect(() => {
    if (typeof document === "undefined" || !document.body) return;
    activeModalHooks += 1;

    if (activeModalHooks === 1 && typeof MutationObserver !== "undefined") {
      bodyObserver = new MutationObserver((mutations) => {
        // Coalesce bursts into one frame and skip pure text/unrelated mutations.
        for (const mutation of mutations) {
          if (
            mutation.type === "attributes" ||
            mutation.addedNodes.length > 0 ||
            mutation.removedNodes.length > 0
          ) {
            scheduleSyncAriaHiddenInert();
            return;
          }
        }
      });
      bodyObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["aria-hidden", "role"],
      });
    }

    syncAriaHiddenInert();
    scheduleSyncAriaHiddenInert();

    return () => {
      activeModalHooks = Math.max(0, activeModalHooks - 1);
      if (activeModalHooks === 0) {
        bodyObserver?.disconnect();
        bodyObserver = null;
        clearManagedInert();
      } else {
        scheduleSyncAriaHiddenInert();
      }
    };
  }, []);
}
