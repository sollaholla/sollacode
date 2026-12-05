import { useEffect } from "react";

let activeModalHooks = 0;
let bodyObserver: MutationObserver | null = null;
const inertManagedElements = new Set<HTMLElement>();

/**
 * Mirrors `inert` onto subtrees that Base UI marks `aria-hidden="true"` while
 * a modal dialog/sheet is open, preventing hidden background controls from
 * remaining keyboard-focusable or leaking into assistive-tech focus trees.
 */
function syncAriaHiddenInert(): void {
  if (typeof document === "undefined" || !document.body) return;
  const openDialogs = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]')).filter(
    (dialog) => {
      const style = getComputedStyle(dialog);
      return (
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        dialog.getBoundingClientRect().width > 0
      );
    },
  );
  if (openDialogs.length === 0) {
    clearManagedInert();
    return;
  }

  const nextTargets = new Set<HTMLElement>();
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('[aria-hidden="true"]'))) {
    // Skip elements inside an open dialog or ancestors of an open dialog.
    if (openDialogs.some((dialog) => dialog.contains(el) || el.contains(dialog))) {
      continue;
    }
    // Only mark the highest aria-hidden ancestor rather than every nested icon.
    if (el.parentElement?.closest('[aria-hidden="true"]') !== null) {
      continue;
    }
    if (el.querySelector("button, a[href], input, select, textarea, [tabindex]") !== null) {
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

function clearManagedInert(): void {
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
      bodyObserver = new MutationObserver(() => {
        syncAriaHiddenInert();
      });
      bodyObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["aria-hidden"],
      });
    }

    syncAriaHiddenInert();
    const rafId =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(syncAriaHiddenInert)
        : null;

    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      activeModalHooks = Math.max(0, activeModalHooks - 1);
      if (activeModalHooks === 0) {
        bodyObserver?.disconnect();
        bodyObserver = null;
        clearManagedInert();
      } else {
        syncAriaHiddenInert();
      }
    };
  }, []);
}
