import { useEffect } from "react";

let activeModalHooks = 0;
let bodyObserver: MutationObserver | null = null;
const inertManagedElements = new Set<HTMLElement>();

/**
 * Mirrors `inert` onto direct `document.body` siblings that Base UI marks
 * `aria-hidden="true"` while a modal dialog/sheet is open, preventing hidden
 * background controls from remaining keyboard-focusable.
 */
function syncBodyAriaHiddenInert(): void {
  if (typeof document === "undefined" || !document.body) return;
  for (const child of Array.from(document.body.children)) {
    if (!(child instanceof HTMLElement)) continue;
    if (child.getAttribute("aria-hidden") === "true") {
      if (!child.inert) {
        child.inert = true;
        inertManagedElements.add(child);
      }
    } else if (inertManagedElements.has(child)) {
      child.inert = false;
      inertManagedElements.delete(child);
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
        syncBodyAriaHiddenInert();
      });
      bodyObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["aria-hidden"],
      });
    }

    syncBodyAriaHiddenInert();
    const rafId =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(syncBodyAriaHiddenInert)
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
        syncBodyAriaHiddenInert();
      }
    };
  }, []);
}
