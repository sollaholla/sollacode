import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLatestRef } from "~/hooks/useLatestRef";

const FOCUSABLE_SELECTOR =
  'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"]), [tabindex="-1"]';

const TABBABLE_SELECTOR =
  'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const MODAL_DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"]';
const TOAST_PORTAL_SELECTOR =
  '[data-slot="toast-portal"], [data-slot="toast-portal-anchored"], [data-slot="toast-viewport"], [data-slot="toast-viewport-anchored"]';

let activeModalHooks = 0;
let portalObserver: MutationObserver | null = null;
let attrObserver: MutationObserver | null = null;
let dialogObserver: MutationObserver | null = null;
const dialogAncestors = new Map<HTMLElement, string>();
let scheduledRafId: number | null = null;
let modalOpenSequence = 0;
const modalOpenOrder = new Map<HTMLElement, number>();
const inertManagedElements = new Set<HTMLElement>();
const closedDialogInertElements = new Set<HTMLElement>();
const ariaHiddenManagedElements = new Map<HTMLElement, string | null>();

function isVisibleElement(el: HTMLElement): boolean {
  const style = getComputedStyle(el);
  return (
    style.display !== "none" &&
    style.visibility !== "hidden" &&
    el.getBoundingClientRect().width > 0
  );
}

function isClosingTransitionElement(el: HTMLElement): boolean {
  return (
    el.hasAttribute("data-ending-style") &&
    (!el.hasAttribute("data-open") || el.hasAttribute("data-closed"))
  );
}

function isClosedOrClosingDialog(el: HTMLElement): boolean {
  // Controlled Base UI modals can declare `data-controlled-open="true"|"false"`
  // so inert/background isolation updates synchronously on controlled open/close
  // before Base UI's `useControlledProp` flushes `data-open`/`data-closed`.
  const controlledOpen = el.getAttribute("data-controlled-open");
  if (controlledOpen === "true") {
    return false;
  }
  if (controlledOpen === "false") {
    return true;
  }
  if (el.hidden || el.hasAttribute("data-closed") || isClosingTransitionElement(el)) {
    return true;
  }
  let ancestor = el.parentElement;
  while (ancestor) {
    if (
      ancestor.hidden ||
      ancestor.hasAttribute("data-closed") ||
      isClosingTransitionElement(ancestor)
    ) {
      return true;
    }
    ancestor = ancestor.parentElement;
  }
  const style = getComputedStyle(el);
  if (style.pointerEvents === "none") {
    return true;
  }
  return false;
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

function isIgnoredElement(el: HTMLElement): boolean {
  if (
    el.tagName === "SCRIPT" ||
    el.tagName === "STYLE" ||
    el.tagName === "TEMPLATE" ||
    el.hasAttribute("data-base-ui-focus-guard")
  ) {
    return true;
  }
  return el.matches(TOAST_PORTAL_SELECTOR) || el.querySelector(TOAST_PORTAL_SELECTOR) !== null;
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

function isTabbableElement(el: HTMLElement): boolean {
  if (el.hasAttribute("disabled") || el.getAttribute("aria-hidden") === "true") {
    return false;
  }
  if (el.closest('[inert], [aria-hidden="true"]') !== null) {
    return false;
  }
  const style = getComputedStyle(el);
  return style.display !== "none" && style.visibility !== "hidden";
}

function visibilityStyle(element: HTMLElement): string {
  const { display, visibility, pointerEvents, contentVisibility } = element.style;
  return [display, visibility, pointerEvents, contentVisibility].join("|");
}

function observeDialogPaths(dialogs: HTMLElement[]): void {
  if (!dialogObserver) return;
  dialogObserver.disconnect();
  dialogAncestors.clear();
  // Include hidden, mounted dialogs so revealing one is observable too. Never
  // subscribe to styles inside the transcript or the contents of a dialog.
  const parents = new Set<HTMLElement>();
  for (const dialog of dialogs) {
    dialogAncestors.set(dialog, visibilityStyle(dialog));
    let node = dialog.parentElement;
    while (node && !parents.has(node)) {
      parents.add(node);
      dialogAncestors.set(node, visibilityStyle(node));
      node = node.parentElement;
    }
  }
  for (const element of dialogAncestors.keys()) {
    dialogObserver.observe(element, {
      attributes: true,
      attributeFilter: ["class", "style"],
      childList:
        parents.has(element) && element !== document.body && element !== document.documentElement,
    });
  }
}

function onDialogPathChange(records: MutationRecord[]): void {
  for (const record of records) {
    if (record.type === "childList") {
      if (
        !Array.from(record.removedNodes).some(
          (node) => node instanceof HTMLElement && dialogAncestors.has(node),
        )
      )
        continue;
    } else if (
      record.attributeName === "style" &&
      record.target instanceof HTMLElement &&
      dialogAncestors.get(record.target) === visibilityStyle(record.target)
    ) {
      // Keyboard and viewport changes often update just height or transform.
      continue;
    }
    syncAriaHiddenInert();
    scheduleSyncAriaHiddenInert();
    return;
  }
}

/**
 * Mirrors `inert` and `aria-hidden="true"` onto background subtrees behind the
 * most recently opened visible modal dialog/sheet — whether portaled under
 * `document.body` (including out-of-order `keepMounted` portals) or rendered
 * inline inside `#root` — while leaving toast viewports and non-modal popups
 * opened from inside the active modal interactive.
 */
export function syncAriaHiddenInert(): void {
  if (typeof document === "undefined" || !document.body) return;
  const allDialogs = Array.from(document.querySelectorAll<HTMLElement>(MODAL_DIALOG_SELECTOR));
  observeDialogPaths(allDialogs);
  const nextClosedDialogs = new Set<HTMLElement>();
  const openDialogs: HTMLElement[] = [];

  for (const dialog of allDialogs) {
    if (isClosedOrClosingDialog(dialog)) {
      if (hasFocusableDescendant(dialog)) {
        nextClosedDialogs.add(dialog);
      }
      continue;
    }
    if (!isExternallyAriaHidden(dialog) && isVisibleElement(dialog)) {
      openDialogs.push(dialog);
    }
  }

  for (const closedDialog of nextClosedDialogs) {
    if (!closedDialog.inert) {
      closedDialog.inert = true;
      closedDialogInertElements.add(closedDialog);
    }
  }
  for (const closedDialog of Array.from(closedDialogInertElements)) {
    if (!nextClosedDialogs.has(closedDialog)) {
      closedDialog.inert = false;
      closedDialogInertElements.delete(closedDialog);
    }
  }

  if (openDialogs.length === 0) {
    modalOpenOrder.clear();
    clearManagedBackgroundInert();
    return;
  }

  const visibleModalSet = new Set<HTMLElement>();
  const modalDialogs = openDialogs.filter((dialog) => dialog.getAttribute("aria-modal") === "true");
  for (const modal of modalDialogs) {
    visibleModalSet.add(modal);
    if (!modalOpenOrder.has(modal)) {
      modalOpenOrder.set(modal, ++modalOpenSequence);
    }
  }
  for (const tracked of Array.from(modalOpenOrder.keys())) {
    if (!visibleModalSet.has(tracked)) {
      modalOpenOrder.delete(tracked);
    }
  }

  // Pick the most recently activated modal dialog (breaking ties by DOM order)
  // so `keepMounted` portals earlier in `document.body` still take precedence
  // when opened on top of another dialog.
  const orderedModals =
    modalDialogs.length > 1
      ? [...modalDialogs].toSorted(
          (left, right) => (modalOpenOrder.get(left) ?? 0) - (modalOpenOrder.get(right) ?? 0),
        )
      : modalDialogs;

  const activeModal = orderedModals[orderedModals.length - 1] ?? null;
  const activeDialog = activeModal ?? openDialogs[openDialogs.length - 1]!;
  const nextTargets = new Set<HTMLElement>();
  const nextAriaHiddenTargets = new Set<HTMLElement>();

  const markBackgroundTarget = (target: HTMLElement) => {
    if (isIgnoredElement(target) || !hasFocusableDescendant(target)) {
      return;
    }
    nextTargets.add(target);
    if (target.getAttribute("aria-hidden") !== "true" || ariaHiddenManagedElements.has(target)) {
      nextAriaHiddenTargets.add(target);
    }
  };

  const activeBodyChild = activeModal ? directBodyChildContaining(activeModal) : null;
  if (activeModal && activeBodyChild) {
    let seenActiveBodyChild = false;
    for (const child of Array.from(document.body.children)) {
      if (child === activeBodyChild) {
        seenActiveBodyChild = true;
        continue;
      }
      if (!(child instanceof HTMLElement)) {
        continue;
      }
      const isAppRoot = child.id === "root";
      const containsDialog =
        child.matches(MODAL_DIALOG_SELECTOR) || child.querySelector(MODAL_DIALOG_SELECTOR) !== null;
      // Isolate `#root`, any lower stacked dialog portal (before or after in DOM
      // order), and any sibling preceding the active modal portal. Non-modal
      // popups (Select/Menu/Popover/Tooltip) mounted after the active modal
      // portal remain interactive.
      if (isAppRoot || containsDialog || !seenActiveBodyChild) {
        markBackgroundTarget(child);
      }
    }

    // When a custom modal renders inline inside `#root` OR nested inside a
    // portaled dialog/sheet (e.g., Mobile `CodeQuickOpenDialog` inside
    // `RightPanelSheet`), walk up to the enclosing body child and isolate every
    // sibling subtree along the ancestor chain.
    const isNestedInsideDialog = activeModal.parentElement?.closest(MODAL_DIALOG_SELECTOR) !== null;
    if (
      activeModal !== activeBodyChild &&
      (activeBodyChild.id === "root" || isNestedInsideDialog)
    ) {
      let current: HTMLElement | null = activeModal;
      while (current && current !== activeBodyChild) {
        const parent: HTMLElement | null = current.parentElement;
        if (!parent) break;
        for (const sibling of Array.from(parent.children)) {
          if (sibling === current || !(sibling instanceof HTMLElement)) {
            continue;
          }
          markBackgroundTarget(sibling);
        }
        current = parent;
      }
    }
  }

  // Subtrees isolated above are already inert, so the page behind the modal and
  // its hundreds of hidden icons are skipped without being searched.
  const hiddenOutsideTargets = Array.from(document.body.children).flatMap((child) =>
    child instanceof HTMLElement && !nextTargets.has(child)
      ? [
          ...(child.matches('[aria-hidden="true"]') ? [child] : []),
          ...child.querySelectorAll<HTMLElement>('[aria-hidden="true"]'),
        ]
      : [],
  );
  for (const el of hiddenOutsideTargets) {
    if (ariaHiddenManagedElements.has(el)) {
      continue;
    }
    if (activeDialog.contains(el) || el.contains(activeDialog)) {
      continue;
    }
    let coveredByTarget = false;
    for (const target of nextTargets) {
      if (target === el || target.contains(el)) {
        coveredByTarget = true;
        break;
      }
    }
    if (coveredByTarget) {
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

  // Apply `inert = true` and synchronously release any focused descendant
  // inside elements becoming hidden BEFORE setting `aria-hidden="true"`, so
  // browsers never block `aria-hidden` on an ancestor with active focus
  // (e.g. closing a stacked CommandPalette over an open mobile Sheet).
  for (const el of nextTargets) {
    if (!el.inert) {
      el.inert = true;
      inertManagedElements.add(el);
    }
  }
  const activeElement = document.activeElement;
  if (activeElement instanceof HTMLElement) {
    for (const el of nextAriaHiddenTargets) {
      if (el.contains(activeElement)) {
        activeElement.blur();
        break;
      }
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

function clearManagedBackgroundInert(): void {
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

function clearManagedInert(): void {
  if (scheduledRafId !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(scheduledRafId);
    scheduledRafId = null;
  }
  clearManagedBackgroundInert();
  for (const element of closedDialogInertElements) {
    element.inert = false;
  }
  closedDialogInertElements.clear();
}

export function useModalInertBackground(): void {
  useEffect(() => {
    if (typeof document === "undefined" || !document.body) return;
    activeModalHooks += 1;

    if (activeModalHooks === 1 && typeof MutationObserver !== "undefined") {
      // Split observation so inner DOM churn (typing into Command Palette or
      // streaming background messages) never triggers reflows: only direct
      // `document.body` portal mounts/unmounts and modal visibility/role
      // attribute transitions schedule a sync pass.
      dialogObserver = new MutationObserver(onDialogPathChange);
      portalObserver = new MutationObserver((mutations) => {
        let sawRemoval = false;
        let sawAddition = false;
        for (const mutation of mutations) {
          if (mutation.removedNodes.length > 0) sawRemoval = true;
          if (mutation.addedNodes.length > 0) sawAddition = true;
        }
        if (sawRemoval || sawAddition) {
          // Synchronously update `#root.inert` on portal mounts/unmounts so
          // newly mounted portals isolate immediately and Base UI's
          // `FloatingFocusManager` `queueMicrotask` never hits stale `inert`,
          // while also scheduling a post-layout frame check for portals whose
          // geometry settles after commit (e.g. `<Suspense>` handoffs).
          syncAriaHiddenInert();
          scheduleSyncAriaHiddenInert();
        }
      });
      portalObserver.observe(document.body, {
        childList: true,
      });

      attrObserver = new MutationObserver((mutations) => {
        let sawClosingTransition = false;
        let sawOtherChange = false;
        for (const mutation of mutations) {
          if (
            mutation.attributeName === "aria-hidden" &&
            mutation.target instanceof HTMLElement &&
            ariaHiddenManagedElements.has(mutation.target) &&
            mutation.target.getAttribute("aria-hidden") === "true"
          ) {
            continue;
          }
          // Streaming rows can change disclosure and accessibility attributes
          // behind a sheet. They are already isolated. Still detect a dialog
          // opening there, including through an ancestor becoming visible.
          const target = mutation.target;
          if (inertManagedElements.size > 0 && target instanceof Element) {
            const background = target.parentElement?.closest<HTMLElement>("[inert]");
            if (
              background &&
              inertManagedElements.has(background) &&
              mutation.attributeName !== "role" &&
              mutation.attributeName !== "aria-modal" &&
              !target.matches(MODAL_DIALOG_SELECTOR) &&
              !target.querySelector(MODAL_DIALOG_SELECTOR)
            ) {
              continue;
            }
          }
          if (
            mutation.attributeName === "data-closed" ||
            mutation.attributeName === "data-ending-style" ||
            mutation.attributeName === "hidden" ||
            mutation.attributeName === "data-open" ||
            mutation.attributeName === "data-controlled-open"
          ) {
            sawClosingTransition = true;
          } else {
            sawOtherChange = true;
          }
        }
        if (sawClosingTransition) {
          // Synchronously release `#root.inert` when an always-mounted Base UI
          // Dialog/AlertDialog/Sheet transitions to closed so `finalFocus` in
          // the subsequent microtask is never silently dropped by `inert`.
          syncAriaHiddenInert();
          scheduleSyncAriaHiddenInert();
        } else if (sawOtherChange) {
          scheduleSyncAriaHiddenInert();
        }
      });
      attrObserver.observe(document.body, {
        subtree: true,
        attributes: true,
        attributeFilter: [
          "aria-hidden",
          "role",
          "aria-modal",
          "hidden",
          "data-open",
          "data-controlled-open",
          "data-starting-style",
          "data-closed",
          "data-ending-style",
        ],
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
        dialogObserver?.disconnect();
        dialogObserver = null;
        dialogAncestors.clear();
        modalOpenOrder.clear();
        clearManagedInert();
      } else {
        // Synchronously un-inert the background when the topmost modal unmounts
        // so dialog `finalFocus` handlers and close effects can immediately
        // return keyboard focus without being silently swallowed by `inert`.
        syncAriaHiddenInert();
        scheduleSyncAriaHiddenInert();
      }
    };
  }, []);
}

/**
 * Returns whether `el` is currently the topmost active `aria-modal="true"`
 * dialog/alertdialog in the document.
 */
export function isTopmostActiveModal(el: HTMLElement | null): boolean {
  if (!el || !el.isConnected || el.inert || el.closest("[inert]") !== null) {
    return false;
  }
  const allDialogs = Array.from(document.querySelectorAll<HTMLElement>(MODAL_DIALOG_SELECTOR));
  const openModals = allDialogs.filter(
    (dialog) =>
      dialog.getAttribute("aria-modal") === "true" &&
      !isClosedOrClosingDialog(dialog) &&
      !isExternallyAriaHidden(dialog) &&
      isVisibleElement(dialog),
  );
  if (openModals.length === 0) {
    // In DOM test environments without layout metrics (`width === 0`), fall
    // back to the last mounted non-closed modal dialog.
    const mountedModals = allDialogs.filter(
      (dialog) => dialog.getAttribute("aria-modal") === "true" && !isClosedOrClosingDialog(dialog),
    );
    return mountedModals[mountedModals.length - 1] === el;
  }
  const ordered =
    openModals.length > 1
      ? [...openModals].toSorted(
          (left, right) => (modalOpenOrder.get(left) ?? 0) - (modalOpenOrder.get(right) ?? 0),
        )
      : openModals;
  return ordered[ordered.length - 1] === el;
}

/**
 * Dismisses a custom modal dialog on capture-phase `Escape` whenever it is the
 * topmost active modal — even if pointer focus moved to non-focusable dialog
 * text or before an input receives focus — preventing outer sheets/dialogs from
 * receiving the key event.
 */
export function useModalEscapeDismiss(
  containerRef: RefObject<HTMLElement | null>,
  onDismiss: () => void,
  enabled = true,
): void {
  const onDismissRef = useLatestRef(onDismiss);

  useEffect(() => {
    if (!enabled || typeof document === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (!isTopmostActiveModal(containerRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      onDismissRef.current();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [containerRef, enabled]);
}

/**
 * Keeps keyboard focus inside a custom fullscreen modal dialog while mounted,
 * moves initial focus into the modal if it is still outside, and restores focus
 * to the previously focused trigger element when the modal closes.
 */
export function useModalFocusTrap(
  containerRef: RefObject<HTMLElement | null>,
  enabled = true,
): void {
  // Capture the invoking trigger before DOM commit so `autoFocus` children
  // inside the modal cannot overwrite `document.activeElement` first.
  const [initialPreviouslyFocused] = useState<HTMLElement | null>(() =>
    enabled && typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  const previouslyFocusedRef = useRef<HTMLElement | null>(initialPreviouslyFocused);
  const enabledRef = useLatestRef(enabled);

  // Capture trigger focus and move focus into the modal synchronously before
  // paint (and before passive `useModalInertBackground` sets `inert` on the
  // trigger's ancestor, which would otherwise blur `document.activeElement`).
  useLayoutEffect(() => {
    if (!enabled || typeof document === "undefined") return;
    const container = containerRef.current;
    if (!container) return;

    // Preserve the original external trigger across React StrictMode
    // double-invocation and re-runs once focus has already moved inside.
    if (
      previouslyFocusedRef.current === null &&
      document.activeElement instanceof HTMLElement &&
      !container.contains(document.activeElement)
    ) {
      previouslyFocusedRef.current = document.activeElement;
    }

    if (!container.contains(document.activeElement)) {
      const first = Array.from(container.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)).find(
        isTabbableElement,
      );
      if (first) {
        first.focus();
      } else {
        if (!container.hasAttribute("tabindex")) {
          container.tabIndex = -1;
        }
        container.focus();
      }
    }
  }, [containerRef, enabled]);

  useEffect(() => {
    if (!enabled || typeof document === "undefined") return;
    const container = containerRef.current;
    if (!container) return;

    const getTabbables = (): HTMLElement[] =>
      Array.from(container.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)).filter(
        isTabbableElement,
      );

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      if (container.inert || container.closest("[inert]") !== null) return;
      if (container.getAttribute("aria-modal") === "true" && !isTopmostActiveModal(container)) {
        return;
      }
      const tabbables = getTabbables();
      if (tabbables.length === 0) {
        event.preventDefault();
        container.focus();
        return;
      }
      const first = tabbables[0]!;
      const last = tabbables[tabbables.length - 1]!;
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;

      if (event.shiftKey) {
        if (!active || active === first || !container.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (!active || active === last || !container.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      // Skip discarding/restoring during React StrictMode's simulated
      // mount-cleanup-remount cycle while the modal stays connected & enabled.
      if (container.isConnected && enabledRef.current) {
        return;
      }
      const previouslyFocused = previouslyFocusedRef.current;
      if (
        previouslyFocused &&
        previouslyFocused.isConnected &&
        !previouslyFocused.inert &&
        previouslyFocused.closest("[inert]") === null
      ) {
        previouslyFocusedRef.current = null;
        previouslyFocused.focus();
      } else if (!container.isConnected) {
        previouslyFocusedRef.current = null;
      }
    };
  }, [containerRef, enabled]);
}

export function isActiveFocusInDocumentContent(): boolean {
  const active = document.activeElement;
  return (
    active instanceof HTMLElement &&
    active.isConnected &&
    active !== document.body &&
    active !== document.documentElement &&
    !active.inert &&
    active.closest(
      '[inert], [aria-hidden="true"], [data-command-palette="true"], [data-controlled-open="false"], [data-closed], [data-ending-style]',
    ) === null
  );
}

export function focusElementIfAvailable(element: HTMLElement | null): boolean {
  if (
    element === null ||
    !element.isConnected ||
    element === document.body ||
    element === document.documentElement ||
    element.hasAttribute("disabled") ||
    element.closest("[inert], [aria-hidden='true']") !== null
  ) {
    return false;
  }
  element.focus({ preventScroll: true });
  return isActiveFocusInDocumentContent();
}

/**
 * Runs `restore` immediately and keeps a short, self-cleaning post-close
 * recovery guard active while a controlled modal (such as Base UI `Dialog.Root`)
 * finishes releasing `inert` / `aria-hidden` and tearing down its portal.
 *
 * This covers both:
 * 1. `#root` still being `inert` during the initial close render, and
 * 2. deferred Chromium inert-blur or Base UI `FloatingFocusManager` teardown
 *    dropping focus back onto `document.body` after the first synchronous restore.
 */
export function restoreFocusWhenBackgroundInteractive(restore: () => boolean): () => void {
  let disposed = false;
  let observer: MutationObserver | null = null;
  let rafId1: number | null = null;
  let rafId2: number | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    observer?.disconnect();
    observer = null;
    if (rafId1 !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId1);
      rafId1 = null;
    }
    if (rafId2 !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId2);
      rafId2 = null;
    }
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    document.removeEventListener("focusout", onFocusOut, true);
    document.removeEventListener("pointerdown", onUserPointerDown, true);
  };

  const attempt = () => {
    if (disposed || isActiveFocusInDocumentContent()) return;
    restore();
  };

  const onUserPointerDown = () => {
    // Disarm as soon as the user initiates a pointer interaction so clicking
    // non-focusable background space is never overridden.
    cleanup();
  };

  const onFocusOut = (event: FocusEvent) => {
    if (disposed) return;
    const nextTarget = event.relatedTarget;
    if (
      nextTarget instanceof HTMLElement &&
      nextTarget !== document.body &&
      nextTarget !== document.documentElement &&
      nextTarget.closest(
        '[inert], [aria-hidden="true"], [data-command-palette="true"], [data-controlled-open="false"], [data-closed], [data-ending-style]',
      ) === null
    ) {
      return;
    }
    queueMicrotask(attempt);
  };

  restore();

  if (typeof MutationObserver !== "undefined" && document.body) {
    observer = new MutationObserver((records) => {
      for (const record of records) {
        const target = record.target;
        if (
          target instanceof HTMLElement &&
          !target.inert &&
          target.getAttribute("aria-hidden") !== "true"
        ) {
          attempt();
          break;
        }
      }
    });
    // Observe `#root` and direct portal wrappers under `document.body` (such as
    // an underlying mobile navigation Sheet) without subtree observation cost.
    for (const child of Array.from(document.body.children)) {
      if (child instanceof HTMLElement) {
        observer.observe(child, {
          attributes: true,
          attributeFilter: ["inert", "aria-hidden"],
        });
      }
    }
  }

  document.addEventListener("focusout", onFocusOut, true);
  document.addEventListener("pointerdown", onUserPointerDown, true);

  queueMicrotask(attempt);
  if (typeof requestAnimationFrame === "function") {
    rafId1 = requestAnimationFrame(() => {
      rafId1 = null;
      attempt();
      if (!disposed) {
        rafId2 = requestAnimationFrame(() => {
          rafId2 = null;
          attempt();
        });
      }
    });
  }

  // Bound the guard to the dialog/sheet exit transition window (up to 300ms
  // CSS transition + portal teardown) so listeners always self-clean.
  timeoutId = setTimeout(cleanup, 500);

  return cleanup;
}
