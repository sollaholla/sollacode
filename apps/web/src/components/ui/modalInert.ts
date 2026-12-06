import { useEffect } from "react";

const FOCUSABLE_SELECTOR =
  'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"]), [tabindex="-1"]';

const MODAL_DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"]';

let activeModalHooks = 0;
let portalObserver: MutationObserver | null = null;
let attrObserver: MutationObserver | null = null;
let scheduledRafId: number | null = null;
const inertManagedElements = new Set<HTMLElement>();
const ariaHiddenManagedElements = new Map<HTMLElement, string | null>();

function isVisibleElement(el: HTMLElement): boolean {
  const style = getComputedStyle(el);
  return (
    style.display !== "none" &&
    style.visibility !== "hidden" &&
    el.getBoundingClientRect().width > 0
  );
}

function isExternallyAriaHidden(el: HTMLElement): boolean {
  let current: HTMLElement | null = el;
  while (current) {
    if (current.getAttribute("aria-hidden") === "true" && !ariaHiddenManagedElements.has(current)) {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

function directBodyChildContaining(el: HTMLElement): HTMLElement | null {
  let current: HTMLElement | null = el;
  while (current && current.parentElement !== document.body) {
    current = current.parentElement;
  }
  return current?.parentElement === document.body ? current : null;
}

function hasFocusableDescendant(el: HTMLElement): boolean {
  return el.matches(FOCUSABLE_SELECTOR) || el.querySelector(FOCUSABLE_SELECTOR) !== null;
}

/**
 * Mirrors `inert` onto subtrees (and leaf interactive nodes) behind an open
 * modal dialog/sheet, and enforces `aria-hidden="true"` + `inert` on preceding
 * `document.body` siblings (such as `#root` or lower stacked portals) when a
 * modal mounts already open before Base UI applies `aria-hidden`.
 */
export function syncAriaHiddenInert(): void {
  if (typeof document === "undefined" || !document.body) return;
  const openDialogs = Array.from(
    document.querySelectorAll<HTMLElement>(MODAL_DIALOG_SELECTOR),
  ).filter((dialog) => !isExternallyAriaHidden(dialog) && isVisibleElement(dialog));
  if (openDialogs.length === 0) {
    clearManagedInert();
    return;
  }

  // Exempt only the topmost active modal dialog so stacked background dialogs
  // (e.g., a sheet behind a mobile drawer) can be made inert cleanly.
  const activeDialog = openDialogs[openDialogs.length - 1]!;
  const nextTargets = new Set<HTMLElement>();
  const nextAriaHiddenTargets = new Set<HTMLElement>();

  // When a true modal dialog (`aria-modal="true"`) mounts already open (e.g.,
  // a persisted mobile sheet on initial render), Base UI can skip marking
  // `#root` aria-hidden. Mark every preceding direct `document.body` sibling
  // (leaving later portals such as selects/menus/toasts opened from inside the
  // modal interactive).
  const modalDialogs = openDialogs.filter((dialog) => dialog.getAttribute("aria-modal") === "true");
  const activeModal = modalDialogs[modalDialogs.length - 1] ?? null;
  const activeBodyChild = activeModal ? directBodyChildContaining(activeModal) : null;
  if (activeModal && activeBodyChild) {
    for (const child of Array.from(document.body.children)) {
      if (child === activeBodyChild) {
        break;
      }
      if (!(child instanceof HTMLElement)) {
        continue;
      }
      if (child.tagName === "SCRIPT" || child.tagName === "STYLE" || child.tagName === "TEMPLATE") {
        continue;
      }
      if (hasFocusableDescendant(child)) {
        nextTargets.add(child);
        if (child.getAttribute("aria-hidden") !== "true" || ariaHiddenManagedElements.has(child)) {
          nextAriaHiddenTargets.add(child);
        }
      }
    }
  }

  for (const el of Array.from(document.querySelectorAll<HTMLElement>('[aria-hidden="true"]'))) {
    if (ariaHiddenManagedElements.has(el)) {
      continue;
    }
    if (activeDialog.contains(el) || el.contains(activeDialog)) {
      continue;
    }
    // Only mark the highest aria-hidden ancestor outside the active dialog.
    const hiddenParent = el.parentElement?.closest<HTMLElement>('[aria-hidden="true"]');
    if (
      hiddenParent !== null &&
      hiddenParent !== undefined &&
      !ariaHiddenManagedElements.has(hiddenParent) &&
      !hiddenParent.contains(activeDialog)
    ) {
      continue;
    }
    if (hasFocusableDescendant(el)) {
      nextTargets.add(el);
    }
  }

  for (const el of nextAriaHiddenTargets) {
    if (!ariaHiddenManagedElements.has(el)) {
      ariaHiddenManagedElements.set(el, el.getAttribute("aria-hidden"));
    }
    if (el.getAttribute("aria-hidden") !== "true") {
      el.setAttribute("aria-hidden", "true");
    }
  }
  for (const [el, prevValue] of Array.from(ariaHiddenManagedElements.entries())) {
    if (!nextAriaHiddenTargets.has(el)) {
      ariaHiddenManagedElements.delete(el);
      if (prevValue === null) {
        el.removeAttribute("aria-hidden");
      } else {
        el.setAttribute("aria-hidden", prevValue);
      }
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
  for (const [element, prevValue] of ariaHiddenManagedElements) {
    if (prevValue === null) {
      element.removeAttribute("aria-hidden");
    } else {
      element.setAttribute("aria-hidden", prevValue);
    }
  }
  ariaHiddenManagedElements.clear();
}

export function useModalInertBackground(): void {
  useEffect(() => {
    if (typeof document === "undefined" || !document.body) return;
    activeModalHooks += 1;

    if (activeModalHooks === 1 && typeof MutationObserver !== "undefined") {
      // Split observation so inner DOM churn (typing into Command Palette or
      // streaming background messages) never triggers reflows: only direct
      // `document.body` portal mounts/unmounts and `aria-hidden`/`role`
      // attribute transitions schedule a sync pass.
      portalObserver = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          if (mutation.addedNodes.length > 0 || mutation.removedNodes.length > 0) {
            scheduleSyncAriaHiddenInert();
            return;
          }
        }
      });
      portalObserver.observe(document.body, {
        childList: true,
      });

      attrObserver = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          if (
            mutation.attributeName === "aria-hidden" &&
            mutation.target instanceof HTMLElement &&
            ariaHiddenManagedElements.has(mutation.target) &&
            mutation.target.getAttribute("aria-hidden") === "true"
          ) {
            continue;
          }
          scheduleSyncAriaHiddenInert();
          return;
        }
      });
      attrObserver.observe(document.body, {
        subtree: true,
        attributes: true,
        attributeFilter: ["aria-hidden", "role", "aria-modal"],
      });
    }

    syncAriaHiddenInert();
    scheduleSyncAriaHiddenInert();

    return () => {
      activeModalHooks = Math.max(0, activeModalHooks - 1);
      if (activeModalHooks === 0) {
        portalObserver?.disconnect();
        portalObserver = null;
        attrObserver?.disconnect();
        attrObserver = null;
        clearManagedInert();
      } else {
        scheduleSyncAriaHiddenInert();
      }
    };
  }, []);
}
