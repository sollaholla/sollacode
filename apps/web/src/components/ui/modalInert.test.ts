// @vitest-environment happy-dom
import { act, createElement, StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { CommandDialog, CommandDialogPopup } from "./command";
import { DIALOG_BACKDROP_CLASS } from "./dialog-styles";
import {
  focusElementIfAvailable,
  isActiveFocusInDocumentContent,
  restoreFocusWhenBackgroundInteractive,
  syncAriaHiddenInert,
  useModalFocusTrap,
  useModalInertBackground,
} from "./modalInert";

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function makeVisible(el: HTMLElement): void {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    width: 320,
    height: 480,
    top: 0,
    left: 0,
    bottom: 480,
    right: 320,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
}

describe("syncAriaHiddenInert", () => {
  it("tracks mounted dialogs through style and ancestor class changes, removal and final cleanup", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const app = document.createElement("main");
    app.id = "root";
    app.setAttribute("aria-hidden", "false");
    app.append(document.createElement("button"));
    const external = document.createElement("button");
    external.inert = true;
    external.setAttribute("aria-hidden", "true");
    const style = document.createElement("style");
    style.textContent = ".concealed [role=dialog] { display: none }";
    const portal = document.createElement("div");
    const wrapper = document.createElement("div");
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.append(document.createElement("button"));
    makeVisible(dialog);
    wrapper.append(dialog);
    portal.append(wrapper);
    document.body.append(style, app, external, portal);
    const root = createRoot(document.createElement("div"));
    function Hook() {
      useModalInertBackground();
      return null;
    }
    const check = async (isolated: boolean) => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      expect(app.inert).toBe(isolated);
      expect(app.getAttribute("aria-hidden")).toBe(String(isolated));
      expect(external.inert).toBe(true);
      expect(external.getAttribute("aria-hidden")).toBe("true");
    };
    try {
      await act(async () => root.render(createElement(Hook)));
      await check(true);
      dialog.style.display = "none";
      await check(false);
      dialog.style.display = "";
      await check(true);
      wrapper.className = "concealed";
      await check(false);
      wrapper.className = "";
      await check(true);
      wrapper.remove();
      await check(false);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
    portal.append(wrapper);
    dialog.style.visibility = "visible";
    await check(false);
  });

  it("marks leaf interactive elements directly carrying aria-hidden='true' as inert", () => {
    const skipLink = document.createElement("a");
    skipLink.href = "#main";
    skipLink.setAttribute("aria-hidden", "true");
    const leafButton = document.createElement("button");
    leafButton.setAttribute("aria-hidden", "true");
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const insideButton = document.createElement("button");
    dialog.append(insideButton);
    makeVisible(dialog);

    document.body.append(skipLink, leafButton, dialog);
    syncAriaHiddenInert();

    expect(skipLink.inert).toBe(true);
    expect(leafButton.inert).toBe(true);
    expect(dialog.inert).toBe(false);
    expect(insideButton.inert).toBe(false);
  });

  it("skips the board behind an open modal, and does not run at all while the person types or the keyboard moves", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    const icons = Array.from({ length: 200 }, () => {
      const button = document.createElement("button");
      const icon = document.createElement("span");
      icon.setAttribute("aria-hidden", "true");
      button.append(icon);
      appRoot.append(button);
      return icon;
    });
    // A hidden control outside every isolated subtree still has to be found.
    const strayPortal = document.createElement("div");
    const strayButton = document.createElement("button");
    strayButton.setAttribute("aria-hidden", "true");
    strayPortal.append(strayButton);
    const portal = document.createElement("div");
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    const textarea = document.createElement("textarea");
    dialog.append(textarea);
    portal.append(dialog);
    makeVisible(dialog);
    document.body.append(appRoot, portal, strayPortal);

    const host = document.createElement("div");
    const Hook = () => {
      useModalInertBackground();
      return null;
    };
    const nextFrame = () =>
      act(async () => {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
    const contains = vi.spyOn(Node.prototype, "contains");
    const query = vi.spyOn(document, "querySelectorAll");
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(Hook)));
      await nextFrame();
      expect(appRoot.inert).toBe(true);
      expect(strayButton.inert).toBe(true);
      const examined = new Set(contains.mock.calls.map(([node]) => node));
      expect(icons.filter((icon) => examined.has(icon))).toHaveLength(0);

      query.mockClear();
      for (const value of ["T", "Ti", "Tidy"]) {
        textarea.value = value;
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
        portal.style.height = `${400 + value.length}px`;
        window.dispatchEvent(new Event("resize"));
        await nextFrame();
      }
      expect(query).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
    expect(appRoot.inert).toBe(false);
    expect(strayButton.inert).toBe(false);
  });

  it("exempts only the topmost active dialog when a lower dialog is hidden behind it", () => {
    const lowerSheet = document.createElement("div");
    lowerSheet.setAttribute("role", "dialog");
    lowerSheet.setAttribute("aria-hidden", "true");
    const lowerBtn = document.createElement("button");
    lowerSheet.append(lowerBtn);
    makeVisible(lowerSheet);

    const topDrawer = document.createElement("div");
    topDrawer.setAttribute("role", "dialog");
    const topBtn = document.createElement("button");
    topDrawer.append(topBtn);
    makeVisible(topDrawer);

    document.body.append(lowerSheet, topDrawer);
    syncAriaHiddenInert();

    expect(lowerSheet.inert).toBe(true);
    expect(topDrawer.inert).toBe(false);
    expect(topBtn.inert).toBe(false);
  });

  it("isolates aria-hidden background controls when an alertdialog is open", () => {
    const appRoot = document.createElement("div");
    appRoot.setAttribute("aria-hidden", "true");
    const bgBtn = document.createElement("button");
    appRoot.append(bgBtn);

    const alertDialog = document.createElement("div");
    alertDialog.setAttribute("role", "alertdialog");
    const confirmBtn = document.createElement("button");
    alertDialog.append(confirmBtn);
    makeVisible(alertDialog);

    document.body.append(appRoot, alertDialog);
    syncAriaHiddenInert();

    expect(appRoot.inert).toBe(true);
    expect(alertDialog.inert).toBe(false);
    expect(confirmBtn.inert).toBe(false);
  });

  it("marks #root inert and aria-hidden when an initially-open modal sheet lacks Base UI aria-hidden, and restores on close", () => {
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    const bgBtn = document.createElement("button");
    appRoot.append(bgBtn);

    const sheetPortal = document.createElement("div");
    const sheetDialog = document.createElement("div");
    sheetDialog.setAttribute("role", "dialog");
    sheetDialog.setAttribute("aria-modal", "true");
    const sheetBtn = document.createElement("button");
    sheetDialog.append(sheetBtn);
    sheetPortal.append(sheetDialog);
    makeVisible(sheetDialog);

    // A later portal (e.g. Select/Popover opened from inside the sheet) must remain interactive.
    const selectPortal = document.createElement("div");
    const selectBtn = document.createElement("button");
    selectPortal.append(selectBtn);

    document.body.append(appRoot, sheetPortal, selectPortal);
    syncAriaHiddenInert();

    expect(appRoot.inert).toBe(true);
    expect(appRoot.getAttribute("aria-hidden")).toBe("true");
    expect(sheetPortal.inert).toBe(false);
    expect(selectPortal.inert).toBe(false);
    expect(selectPortal.getAttribute("aria-hidden")).toBeNull();

    // Closing the sheet restores #root cleanly.
    sheetPortal.remove();
    syncAriaHiddenInert();

    expect(appRoot.inert).toBe(false);
    expect(appRoot.getAttribute("aria-hidden")).toBeNull();
  });

  it("keeps #root inert and restores the lower modal when a stacked top modal closes", () => {
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    appRoot.append(document.createElement("button"));

    const lowerPortal = document.createElement("div");
    const lowerDialog = document.createElement("div");
    lowerDialog.setAttribute("role", "dialog");
    lowerDialog.setAttribute("aria-modal", "true");
    lowerDialog.append(document.createElement("button"));
    lowerPortal.append(lowerDialog);
    makeVisible(lowerDialog);

    const upperPortal = document.createElement("div");
    const upperDialog = document.createElement("div");
    upperDialog.setAttribute("role", "alertdialog");
    upperDialog.setAttribute("aria-modal", "true");
    upperDialog.append(document.createElement("button"));
    upperPortal.append(upperDialog);
    makeVisible(upperDialog);

    document.body.append(appRoot, lowerPortal, upperPortal);
    syncAriaHiddenInert();

    expect(appRoot.inert).toBe(true);
    expect(appRoot.getAttribute("aria-hidden")).toBe("true");
    expect(lowerPortal.inert).toBe(true);
    expect(lowerPortal.getAttribute("aria-hidden")).toBe("true");
    expect(upperPortal.inert).toBe(false);

    upperPortal.remove();
    syncAriaHiddenInert();

    expect(appRoot.inert).toBe(true);
    expect(appRoot.getAttribute("aria-hidden")).toBe("true");
    expect(lowerPortal.inert).toBe(false);
    expect(lowerPortal.getAttribute("aria-hidden")).toBeNull();
  });

  it("isolates sibling subtrees when a custom modal renders inline inside #root", () => {
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    const sidebar = document.createElement("aside");
    sidebar.append(document.createElement("button"));
    const main = document.createElement("main");
    const chatTimeline = document.createElement("section");
    chatTimeline.append(document.createElement("button"));
    const inlineModal = document.createElement("div");
    inlineModal.setAttribute("role", "dialog");
    inlineModal.setAttribute("aria-modal", "true");
    const modalBtn = document.createElement("button");
    inlineModal.append(modalBtn);
    makeVisible(inlineModal);

    main.append(chatTimeline, inlineModal);
    appRoot.append(sidebar, main);
    document.body.append(appRoot);

    syncAriaHiddenInert();

    expect(sidebar.inert).toBe(true);
    expect(sidebar.getAttribute("aria-hidden")).toBe("true");
    expect(chatTimeline.inert).toBe(true);
    expect(chatTimeline.getAttribute("aria-hidden")).toBe("true");
    expect(inlineModal.inert).toBe(false);
    expect(modalBtn.inert).toBe(false);

    inlineModal.remove();
    syncAriaHiddenInert();

    expect(sidebar.inert).toBe(false);
    expect(sidebar.getAttribute("aria-hidden")).toBeNull();
    expect(chatTimeline.inert).toBe(false);
    expect(chatTimeline.getAttribute("aria-hidden")).toBeNull();
  });

  it("automatically un-inerts #root via MutationObserver when an inline #root modal or its wrapper unmounts without calling syncAriaHiddenInert", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    const sidebar = document.createElement("aside");
    sidebar.append(document.createElement("button"));
    const main = document.createElement("main");
    const statusBar = document.createElement("footer");
    statusBar.append(document.createElement("button"));
    const modalWrapper = document.createElement("div");
    const inlineModal = document.createElement("div");
    inlineModal.setAttribute("role", "dialog");
    inlineModal.setAttribute("aria-modal", "true");
    inlineModal.append(document.createElement("button"));
    makeVisible(inlineModal);
    modalWrapper.append(inlineModal);
    main.append(statusBar, modalWrapper);
    appRoot.append(sidebar, main);

    // Simulates an unrelated closed Dialog/Sheet keeping `activeModalHooks >= 1`.
    const hookHost = document.createElement("div");
    document.body.append(appRoot, hookHost);
    const root = createRoot(hookHost);
    function AmbientHookHost() {
      useModalInertBackground();
      return null;
    }

    try {
      await act(async () => {
        root.render(createElement(AmbientHookHost));
      });

      expect(sidebar.inert).toBe(true);
      expect(sidebar.getAttribute("aria-hidden")).toBe("true");
      expect(statusBar.inert).toBe(true);
      expect(statusBar.getAttribute("aria-hidden")).toBe("true");
      expect(inlineModal.inert).toBe(false);

      // Unmount the wrapper containing the inline modal WITHOUT calling syncAriaHiddenInert().
      modalWrapper.remove();
      await Promise.resolve();
      await Promise.resolve();

      expect(sidebar.inert).toBe(false);
      expect(sidebar.getAttribute("aria-hidden")).toBeNull();
      expect(statusBar.inert).toBe(false);
      expect(statusBar.getAttribute("aria-hidden")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("isolates outer portaled Sheet siblings behind a nested inline modal and restores them on close while keeping #root inert", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    appRoot.append(document.createElement("button"));

    const sheetPortal = document.createElement("div");
    sheetPortal.id = "_r_sheet_portal_";
    const focusGuardStart = document.createElement("span");
    focusGuardStart.setAttribute("data-base-ui-focus-guard", "");
    focusGuardStart.tabIndex = 0;
    const outerSheet = document.createElement("div");
    outerSheet.setAttribute("role", "dialog");
    outerSheet.setAttribute("aria-modal", "true");
    const sheetHeader = document.createElement("header");
    sheetHeader.append(document.createElement("button"));
    const sheetBody = document.createElement("section");
    const editorToolbar = document.createElement("div");
    editorToolbar.append(document.createElement("button"));
    const innerModal = document.createElement("div");
    innerModal.setAttribute("role", "dialog");
    innerModal.setAttribute("aria-modal", "true");
    innerModal.append(document.createElement("input"));
    makeVisible(outerSheet);
    makeVisible(innerModal);

    sheetBody.append(editorToolbar, innerModal);
    outerSheet.append(sheetHeader, sheetBody);
    sheetPortal.append(focusGuardStart, outerSheet);

    const hookHost = document.createElement("div");
    document.body.append(appRoot, sheetPortal, hookHost);
    const root = createRoot(hookHost);
    function AmbientHookHost() {
      useModalInertBackground();
      return null;
    }

    try {
      await act(async () => {
        root.render(createElement(AmbientHookHost));
      });

      expect(appRoot.inert).toBe(true);
      expect(appRoot.getAttribute("aria-hidden")).toBe("true");
      expect(sheetHeader.inert).toBe(true);
      expect(sheetHeader.getAttribute("aria-hidden")).toBe("true");
      expect(editorToolbar.inert).toBe(true);
      expect(editorToolbar.getAttribute("aria-hidden")).toBe("true");
      expect(focusGuardStart.inert).toBe(false);
      expect(innerModal.inert).toBe(false);

      // Removing the nested inline modal un-inerts outer Sheet controls via observer
      // while leaving `#root` inert for the still-open outer Sheet.
      innerModal.remove();
      await Promise.resolve();
      await Promise.resolve();

      expect(sheetHeader.inert).toBe(false);
      expect(sheetHeader.getAttribute("aria-hidden")).toBeNull();
      expect(editorToolbar.inert).toBe(false);
      expect(editorToolbar.getAttribute("aria-hidden")).toBeNull();
      expect(appRoot.inert).toBe(true);
      expect(appRoot.getAttribute("aria-hidden")).toBe("true");
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("synchronously un-inerts #root on data-closed transition so Base UI finalFocus microtask restores trigger focus", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    const accountsLink = document.createElement("button");
    accountsLink.textContent = "Accounts";
    appRoot.append(accountsLink);

    const alertPortal = document.createElement("div");
    const alertDialog = document.createElement("div");
    alertDialog.setAttribute("role", "alertdialog");
    alertDialog.setAttribute("aria-modal", "true");
    alertDialog.setAttribute("data-open", "");
    const cancelBtn = document.createElement("button");
    cancelBtn.textContent = "Cancel";
    alertDialog.append(cancelBtn);
    alertPortal.append(alertDialog);
    makeVisible(alertDialog);

    const hookHost = document.createElement("div");
    document.body.append(appRoot, alertPortal, hookHost);
    const root = createRoot(hookHost);
    function AmbientHookHost() {
      useModalInertBackground();
      return null;
    }

    try {
      await act(async () => {
        root.render(createElement(AmbientHookHost));
      });
      expect(appRoot.inert).toBe(true);

      // Simulate Base UI AlertDialog closing: sets `data-closed` / `data-ending-style`
      // and queues a microtask (FloatingFocusManager returnFocus) to restore trigger focus.
      alertDialog.removeAttribute("data-open");
      alertDialog.setAttribute("data-closed", "");
      alertDialog.setAttribute("data-ending-style", "");
      let focusedAfterClose = false;
      queueMicrotask(() => {
        if (!appRoot.inert) {
          accountsLink.focus();
          focusedAfterClose = document.activeElement === accountsLink;
        }
      });

      await Promise.resolve();
      await Promise.resolve();
      expect(appRoot.inert).toBe(false);
      expect(focusedAfterClose).toBe(true);
      expect(document.activeElement).toBe(accountsLink);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("preserves trigger focus across StrictMode and dynamic enabled toggles when background stays inert", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    document.body.append(appRoot);
    const root = createRoot(appRoot);

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute("role") === "dialog") {
          return {
            width: 400,
            height: 300,
            top: 0,
            left: 0,
            bottom: 300,
            right: 400,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          };
        }
        return {
          width: 0,
          height: 0,
          top: 0,
          left: 0,
          bottom: 0,
          right: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        };
      });

    function InnerModal({ trapEnabled, onClose }: { trapEnabled: boolean; onClose: () => void }) {
      const ref = useRef<HTMLDivElement>(null);
      useModalInertBackground();
      useModalFocusTrap(ref, trapEnabled);
      return createElement(
        "div",
        { ref, role: "dialog", "aria-modal": "true" },
        createElement("button", { type: "button", onClick: onClose }, "Close modal"),
      );
    }

    function Harness() {
      useModalInertBackground();
      const [open, setOpen] = useState(false);
      const [trapEnabled, setTrapEnabled] = useState(true);
      return createElement(
        "div",
        null,
        createElement(
          "section",
          null,
          createElement(
            "button",
            { type: "button", "data-testid": "trigger", onClick: () => setOpen(true) },
            "Open",
          ),
        ),
        createElement(
          "button",
          {
            type: "button",
            "data-testid": "toggle-trap",
            onClick: () => setTrapEnabled((prev) => !prev),
          },
          "Toggle trap",
        ),
        open ? createElement(InnerModal, { trapEnabled, onClose: () => setOpen(false) }) : null,
      );
    }

    try {
      await act(async () => {
        root.render(createElement(StrictMode, null, createElement(Harness)));
      });
      const trigger = appRoot.querySelector<HTMLButtonElement>('[data-testid="trigger"]')!;
      const toggleTrap = appRoot.querySelector<HTMLButtonElement>('[data-testid="toggle-trap"]')!;
      trigger.focus();
      await act(async () => trigger.click());

      // Toggle enabled false -> true while dialog stays mounted & background stays inert.
      await act(async () => toggleTrap.click());
      await act(async () => toggleTrap.click());

      const closeBtn = [...appRoot.querySelectorAll<HTMLButtonElement>("button")].find(
        (b) => b.textContent === "Close modal",
      )!;
      await act(async () => closeBtn.click());
      expect(document.activeElement).toBe(trigger);
    } finally {
      rectSpy.mockRestore();
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("keeps #root isolated with zero leaked inner inert nodes across a Suspense fallback-to-portal modal handoff", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const rafCallbacks: Array<FrameRequestCallback> = [];
    const rafSpy = vi
      .spyOn(globalThis, "requestAnimationFrame")
      .mockImplementation((cb: FrameRequestCallback) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      });
    const cancelRafSpy = vi
      .spyOn(globalThis, "cancelAnimationFrame")
      .mockImplementation(() => undefined);

    const appRoot = document.createElement("div");
    appRoot.id = "root";
    const sidebar = document.createElement("aside");
    sidebar.append(document.createElement("button"));
    const main = document.createElement("main");
    main.append(document.createElement("button"));
    appRoot.append(sidebar, main);

    // Bridge hook stays mounted across the Suspense fallback -> lazy portal swap.
    const bridgeHost = document.createElement("div");
    document.body.append(appRoot, bridgeHost);
    const root = createRoot(bridgeHost);
    function Bridge() {
      useModalInertBackground();
      return null;
    }

    try {
      await act(async () => {
        root.render(createElement(StrictMode, null, createElement(Bridge)));
      });

      // Phase 1: Loading fallback portal mounts under document.body.
      const fallbackPortal = document.createElement("div");
      const fallbackDialog = document.createElement("div");
      fallbackDialog.setAttribute("role", "dialog");
      fallbackDialog.setAttribute("aria-modal", "true");
      fallbackDialog.append(document.createElement("button"));
      makeVisible(fallbackDialog);
      fallbackPortal.append(fallbackDialog);
      document.body.append(fallbackPortal);
      syncAriaHiddenInert();
      for (const cb of rafCallbacks.splice(0)) cb(0);
      expect(appRoot.inert).toBe(true);
      expect(sidebar.inert).toBe(false);
      cancelRafSpy.mockClear();

      // Phase 2: Fallback portal unmounts while lazy CommandDialogPopup portal
      // mounts with initial width === 0 (pre-layout), then gains layout width on next frame.
      let lazyWidth = 0;
      const lazyPortal = document.createElement("div");
      const lazyDialog = document.createElement("div");
      lazyDialog.setAttribute("role", "dialog");
      lazyDialog.setAttribute("aria-modal", "true");
      lazyDialog.append(document.createElement("input"));
      vi.spyOn(lazyDialog, "getBoundingClientRect").mockImplementation(() => ({
        width: lazyWidth,
        height: lazyWidth > 0 ? 400 : 0,
        top: 0,
        left: 0,
        bottom: lazyWidth > 0 ? 400 : 0,
        right: lazyWidth,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }));
      lazyPortal.append(lazyDialog);

      fallbackPortal.remove();
      document.body.append(lazyPortal);
      await Promise.resolve();
      await Promise.resolve();

      // Next animation frame: layout has settled (`width = 576`) and the
      // scheduled rAF must NOT have been cancelled by `clearManagedBackgroundInert`.
      lazyWidth = 576;
      const pending = rafCallbacks.splice(0);
      for (const cb of pending) cb(16);

      expect(cancelRafSpy).not.toHaveBeenCalled();
      expect(appRoot.inert).toBe(true);
      expect(appRoot.getAttribute("aria-hidden")).toBe("true");
      expect(appRoot.querySelectorAll("[inert]").length).toBe(0);
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("isolates a later-DOM portal when an earlier keepMounted portal opens on top of it", () => {
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    appRoot.append(document.createElement("button"));

    // Earlier keepMounted portal starts hidden (width 0 / display none).
    const earlierPortal = document.createElement("div");
    const earlierDialog = document.createElement("div");
    earlierDialog.setAttribute("role", "dialog");
    earlierDialog.setAttribute("aria-modal", "true");
    earlierDialog.style.display = "none";
    earlierDialog.append(document.createElement("button"));
    earlierPortal.append(earlierDialog);

    // Later portal opens first.
    const laterPortal = document.createElement("div");
    const laterDialog = document.createElement("div");
    laterDialog.setAttribute("role", "dialog");
    laterDialog.setAttribute("aria-modal", "true");
    laterDialog.append(document.createElement("button"));
    laterPortal.append(laterDialog);
    makeVisible(laterDialog);

    // Toast portal must never be made inert.
    const toastPortal = document.createElement("div");
    toastPortal.setAttribute("data-slot", "toast-portal");
    toastPortal.append(document.createElement("button"));

    document.body.append(appRoot, earlierPortal, laterPortal, toastPortal);
    syncAriaHiddenInert();

    expect(appRoot.inert).toBe(true);
    expect(laterPortal.inert).toBe(false);
    expect(toastPortal.inert).toBe(false);

    // Now the earlier keepMounted portal opens on top of the later portal.
    earlierDialog.style.display = "flex";
    makeVisible(earlierDialog);
    syncAriaHiddenInert();

    expect(appRoot.inert).toBe(true);
    expect(laterPortal.inert).toBe(true);
    expect(laterPortal.getAttribute("aria-hidden")).toBe("true");
    expect(earlierPortal.inert).toBe(false);
    expect(earlierPortal.getAttribute("aria-hidden")).toBeNull();
    expect(toastPortal.inert).toBe(false);
  });

  it("notices a dialog revealed by an ancestor inside an isolated background", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const app = document.createElement("div");
    app.id = "root";
    const wrapper = document.createElement("div");
    wrapper.hidden = true;
    const inline = document.createElement("div");
    const sheet = document.createElement("div");
    for (const dialog of [inline, sheet]) {
      dialog.setAttribute("role", "dialog");
      dialog.setAttribute("aria-modal", "true");
      dialog.append(document.createElement("button"));
      makeVisible(dialog);
    }
    wrapper.append(inline);
    app.append(wrapper);
    document.body.append(app, sheet);
    function Hook() {
      useModalInertBackground();
      return null;
    }
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(createElement(Hook)));
      expect(app.inert).toBe(true);
      wrapper.hidden = false;
      await Promise.resolve();
      expect(app.inert).toBe(false);
      expect(sheet.inert).toBe(true);
      wrapper.hidden = true;
      await Promise.resolve();
      expect(sheet.inert).toBe(false);
      expect(app.inert).toBe(true);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("releases #root and marks a Base UI data-closed/data-ending-style sheet inert so off-screen buttons cannot deadlock the app", () => {
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    appRoot.append(document.createElement("button"));

    const sheetPortal = document.createElement("div");
    const sheetDialog = document.createElement("div");
    sheetDialog.setAttribute("role", "dialog");
    sheetDialog.setAttribute("aria-modal", "true");
    sheetDialog.setAttribute("data-open", "");
    sheetDialog.append(document.createElement("button"));
    sheetPortal.append(sheetDialog);
    makeVisible(sheetDialog);

    document.body.append(appRoot, sheetPortal);
    syncAriaHiddenInert();

    expect(appRoot.inert).toBe(true);
    expect(appRoot.getAttribute("aria-hidden")).toBe("true");
    expect(sheetDialog.inert).toBe(false);

    // Base UI transitions the sheet to closed/ending-style while keeping it mounted off-screen.
    sheetDialog.removeAttribute("data-open");
    sheetDialog.setAttribute("data-closed", "");
    sheetDialog.setAttribute("data-ending-style", "");
    syncAriaHiddenInert();

    expect(appRoot.inert).toBe(false);
    expect(appRoot.getAttribute("aria-hidden")).toBeNull();
    expect(sheetDialog.inert).toBe(true);

    // Re-opening the same keepMounted sheet restores interactivity on the sheet and isolates #root again.
    sheetDialog.removeAttribute("data-closed");
    sheetDialog.removeAttribute("data-ending-style");
    sheetDialog.setAttribute("data-open", "");
    syncAriaHiddenInert();

    expect(sheetDialog.inert).toBe(false);
    expect(appRoot.inert).toBe(true);
    expect(appRoot.getAttribute("aria-hidden")).toBe("true");
  });

  it("keeps an open pointer-events-auto CommandDialogPopup interactive inside a pointer-events-none viewport", () => {
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    appRoot.append(document.createElement("button"));

    const portal = document.createElement("div");
    const viewport = document.createElement("div");
    viewport.style.pointerEvents = "none";
    const popup = document.createElement("div");
    popup.setAttribute("role", "dialog");
    popup.setAttribute("aria-modal", "true");
    popup.setAttribute("data-open", "");
    popup.setAttribute("data-slot", "command-dialog-popup");
    popup.style.pointerEvents = "auto";
    const input = document.createElement("input");
    popup.append(input);
    viewport.append(popup);
    portal.append(viewport);
    makeVisible(popup);

    document.body.append(appRoot, portal);
    syncAriaHiddenInert();

    expect(popup.inert).toBe(false);
    expect(portal.inert).toBe(false);
    expect(appRoot.inert).toBe(true);
    expect(appRoot.getAttribute("aria-hidden")).toBe("true");
  });

  it("disables pointer events on closing and closed dialog backdrops", () => {
    expect(DIALOG_BACKDROP_CLASS).toContain("data-closed:pointer-events-none");
    expect(DIALOG_BACKDROP_CLASS).toContain("data-ending-style:pointer-events-none");
  });

  it("keeps open dialog interactive when data-open coexists with data-ending-style and skips descendants of inert #root", () => {
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    const hiddenInner = document.createElement("div");
    hiddenInner.setAttribute("aria-hidden", "true");
    hiddenInner.append(document.createElement("button"));
    appRoot.append(document.createElement("button"), hiddenInner);

    const portal = document.createElement("div");
    const popup = document.createElement("div");
    popup.setAttribute("role", "dialog");
    popup.setAttribute("aria-modal", "true");
    popup.setAttribute("data-open", "");
    popup.setAttribute("data-ending-style", "");
    const input = document.createElement("input");
    popup.append(input);
    portal.append(popup);
    makeVisible(popup);

    document.body.append(appRoot, portal);
    syncAriaHiddenInert();

    expect(popup.inert).toBe(false);
    expect(appRoot.inert).toBe(true);
    expect(hiddenInner.inert).toBe(false);
    expect(appRoot.querySelectorAll("[inert]").length).toBe(0);

    // Close transition marks `popup.inert = true` and un-inerts `#root`;
    // on immediate 0ms reopen while stale `data-closed`/`data-ending-style`
    // remain, `data-controlled-open="true"` must immediately clear `popup.inert`
    // and re-isolate `#root`.
    popup.removeAttribute("data-open");
    popup.setAttribute("data-closed", "");
    syncAriaHiddenInert();
    expect(popup.inert).toBe(true);
    expect(appRoot.inert).toBe(false);

    popup.setAttribute("data-controlled-open", "true");
    syncAriaHiddenInert();
    expect(popup.inert).toBe(false);
    expect(appRoot.inert).toBe(true);

    // Controlled close (`data-controlled-open="false"`) must immediately mark
    // the dialog closing and release `#root` even before Base UI flushes `data-closed`.
    popup.removeAttribute("data-closed");
    popup.setAttribute("data-open", "");
    popup.setAttribute("data-controlled-open", "false");
    syncAriaHiddenInert();
    expect(popup.inert).toBe(true);
    expect(appRoot.inert).toBe(false);
  });

  it("keeps Base UI CommandDialogPopup interactive and focused across repeated open/close/reopen cycles under StrictMode", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    document.body.append(appRoot);
    const root = createRoot(appRoot);

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute("role") === "dialog") {
          return {
            width: 576,
            height: 420,
            top: 0,
            left: 0,
            bottom: 420,
            right: 576,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          };
        }
        return {
          width: 0,
          height: 0,
          top: 0,
          left: 0,
          bottom: 0,
          right: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        };
      });

    const composerFocusAtEndSpy = vi.fn();

    function Harness() {
      const [open, setOpen] = useState(false);
      const [session, setSession] = useState(0);
      const triggerRef = useRef<HTMLButtonElement | null>(null);
      const composerRef = useRef<HTMLDivElement | null>(null);
      const wasOpenRef = useRef(false);

      useEffect(() => {
        const wasOpen = wasOpenRef.current;
        wasOpenRef.current = open;
        if (!wasOpen || open) return;
        return restoreFocusWhenBackgroundInteractive(() => {
          syncAriaHiddenInert();
          if (isActiveFocusInDocumentContent()) return true;
          const rootEl = document.getElementById("root");
          if (rootEl && (rootEl.inert || rootEl.getAttribute("aria-hidden") === "true")) {
            return false;
          }
          const prev = triggerRef.current;
          if (prev) {
            if (prev.isConnected && prev.closest('[inert], [aria-hidden="true"]') !== null) {
              return false;
            }
            if (focusElementIfAvailable(prev)) return true;
          }
          // Mirrors Lexical's async `focusAtEnd()` fallback in `CommandPalette.tsx`.
          composerFocusAtEndSpy();
          setTimeout(() => composerRef.current?.focus(), 30);
          return false;
        });
      }, [open]);

      useEffect(() => {
        if (!open) return;
        syncAriaHiddenInert();
        const dialog = document.querySelector<HTMLElement>('[data-command-palette="true"]');
        if (dialog) {
          if (dialog.inert) dialog.inert = false;
          if (!dialog.contains(document.activeElement)) {
            dialog.querySelector<HTMLElement>("input")?.focus({ preventScroll: true });
          }
        }
      }, [open, session]);

      return createElement(
        "div",
        null,
        createElement(
          "button",
          {
            ref: triggerRef,
            type: "button",
            "data-testid": "open-palette",
            onClick: () => {
              setSession((n) => n + 1);
              setOpen(true);
            },
          },
          "Open",
        ),
        createElement(
          "button",
          {
            type: "button",
            "data-testid": "close-palette",
            onClick: () => setOpen(false),
          },
          "Close",
        ),
        createElement("div", {
          ref: composerRef,
          contentEditable: true,
          tabIndex: 0,
          "data-testid": "composer-editor",
        }),
        createElement(
          CommandDialog,
          { open, onOpenChange: setOpen },
          createElement(
            CommandDialogPopup,
            {
              "aria-label": "Command palette",
              "data-command-palette": "true",
              "data-controlled-open": open ? "true" : "false",
              finalFocus: () => false,
            } as React.ComponentProps<typeof CommandDialogPopup>,
            createElement("input", {
              key: session,
              autoFocus: true,
              "data-testid": "palette-input",
              type: "text",
            }),
          ),
        ),
      );
    }

    try {
      await act(async () => {
        root.render(createElement(StrictMode, null, createElement(Harness)));
      });
      const openBtn = appRoot.querySelector<HTMLButtonElement>('[data-testid="open-palette"]')!;
      const closeBtn = appRoot.querySelector<HTMLButtonElement>('[data-testid="close-palette"]')!;

      for (let cycle = 1; cycle <= 3; cycle++) {
        openBtn.focus();
        await act(async () => {
          openBtn.click();
          await vi.advanceTimersByTimeAsync(50);
        });
        syncAriaHiddenInert();

        const dialog = document.body.querySelector<HTMLElement>(
          '[data-slot="command-dialog-popup"]',
        );
        const input = document.body.querySelector<HTMLInputElement>(
          '[data-testid="palette-input"]',
        );
        expect(dialog).not.toBeNull();
        expect(input).not.toBeNull();
        expect(dialog!.inert).toBe(false);
        expect(dialog!.hasAttribute("data-ending-style")).toBe(false);
        expect(appRoot.inert).toBe(true);
        expect(appRoot.querySelectorAll("[inert]").length).toBe(0);
        expect(document.activeElement).toBe(input);
        // Active element inside the palette must NOT count as document content
        // so synchronous post-close restoration never bails out while closing.
        expect(isActiveFocusInDocumentContent()).toBe(false);

        await act(async () => {
          closeBtn.click();
          await vi.advanceTimersByTimeAsync(50);
        });
        syncAriaHiddenInert();
        expect(appRoot.inert).toBe(false);
        expect(document.activeElement).toBe(openBtn);
        expect(composerFocusAtEndSpy).not.toHaveBeenCalled();
        expect(isActiveFocusInDocumentContent()).toBe(true);
      }

      // 5 consecutive rapid 0ms close -> immediate reopen cycles before exit timers
      // complete must keep focus on the trigger on close (never stolen by composer)
      // and immediately focus the palette input on reopen.
      for (let trial = 1; trial <= 5; trial++) {
        await act(async () => {
          openBtn.click();
          await vi.advanceTimersByTimeAsync(50);
        });
        await act(async () => {
          closeBtn.click();
        });
        expect(document.activeElement).toBe(openBtn);
        expect(composerFocusAtEndSpy).not.toHaveBeenCalled();
        // Reopen immediately with zero elapsed transition time via focused trigger.
        await act(async () => {
          (document.activeElement as HTMLElement).click();
          await Promise.resolve();
        });
        syncAriaHiddenInert();
        const rapidDialog = document.body.querySelector<HTMLElement>(
          '[data-slot="command-dialog-popup"]',
        );
        const rapidInput = document.body.querySelector<HTMLInputElement>(
          '[data-testid="palette-input"]',
        );
        expect(rapidDialog).not.toBeNull();
        expect(rapidInput).not.toBeNull();
        expect(rapidDialog!.inert).toBe(false);
        expect(appRoot.inert).toBe(true);
        expect(document.activeElement).toBe(rapidInput);
      }
      // Verify post-close recovery guard catches a deferred Chromium/Base UI
      // blur back to `document.body` immediately (without waiting for
      // `onOpenChangeComplete`), while respecting explicit user focus changes
      // and pointer interactions.
      await act(async () => {
        closeBtn.click();
      });
      expect(document.activeElement).toBe(openBtn);
      // Simulate Chromium/Base UI dropping focus back to `document.body` right
      // after the initial synchronous restore succeeded.
      await act(async () => {
        openBtn.blur();
        openBtn.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
        await Promise.resolve();
      });
      expect(document.activeElement).toBe(openBtn);

      // Moving focus to another valid interactive element must NOT be overridden.
      await act(async () => {
        closeBtn.focus();
        await Promise.resolve();
      });
      expect(document.activeElement).toBe(closeBtn);

      // Pointerdown disarms the guard so clicking blank space is never fought.
      await act(async () => {
        document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
        closeBtn.blur();
        closeBtn.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
        await Promise.resolve();
      });
      expect(document.activeElement).toBe(document.body);
      expect(composerFocusAtEndSpy).not.toHaveBeenCalled();
    } finally {
      rectSpy.mockRestore();
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("marks a closing stacked portal inert and blurs its focused input before setting aria-hidden", () => {
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    appRoot.append(document.createElement("button"));

    const sheetPortal = document.createElement("div");
    const sheetDialog = document.createElement("div");
    sheetDialog.setAttribute("role", "dialog");
    sheetDialog.setAttribute("aria-modal", "true");
    sheetDialog.setAttribute("data-open", "");
    sheetDialog.append(document.createElement("button"));
    sheetPortal.append(sheetDialog);
    makeVisible(sheetDialog);

    const palettePortal = document.createElement("div");
    const paletteDialog = document.createElement("div");
    paletteDialog.setAttribute("role", "dialog");
    paletteDialog.setAttribute("aria-modal", "true");
    paletteDialog.setAttribute("data-controlled-open", "true");
    const paletteInput = document.createElement("input");
    paletteDialog.append(paletteInput);
    palettePortal.append(paletteDialog);
    makeVisible(paletteDialog);

    document.body.append(appRoot, sheetPortal, palettePortal);
    syncAriaHiddenInert();
    paletteInput.focus();
    expect(document.activeElement).toBe(paletteInput);

    // Record exact DOM state at the moment `aria-hidden="true"` is applied to
    // the closing stacked portal: it must ALREADY be `inert` and MUST NOT still
    // contain `document.activeElement` (avoiding Chromium's blocked aria-hidden warning).
    const events: Array<{ inert: boolean; stillContainsActive: boolean }> = [];
    const origSetAttr = palettePortal.setAttribute.bind(palettePortal);
    vi.spyOn(palettePortal, "setAttribute").mockImplementation((name: string, value: string) => {
      if (name === "aria-hidden" && value === "true") {
        events.push({
          inert: palettePortal.inert,
          stillContainsActive: palettePortal.contains(document.activeElement),
        });
      }
      origSetAttr(name, value);
    });

    paletteDialog.setAttribute("data-controlled-open", "false");
    syncAriaHiddenInert();

    expect(events).toEqual([{ inert: true, stillContainsActive: false }]);
    expect(palettePortal.inert).toBe(true);
    expect(palettePortal.getAttribute("aria-hidden")).toBe("true");
    expect(sheetPortal.inert).toBe(false);
    expect(sheetPortal.getAttribute("aria-hidden")).toBeNull();
  });

  it("restores focus to an underlying portaled Sheet trigger when a stacked dialog closes while #root remains inert", async () => {
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    appRoot.append(document.createElement("button"));

    const sheetPortal = document.createElement("div");
    const sheetDialog = document.createElement("div");
    sheetDialog.setAttribute("role", "dialog");
    sheetDialog.setAttribute("aria-modal", "true");
    sheetDialog.setAttribute("data-open", "");
    const sheetSearchBtn = document.createElement("button");
    sheetSearchBtn.textContent = "Search";
    sheetDialog.append(sheetSearchBtn);
    sheetPortal.append(sheetDialog);
    makeVisible(sheetDialog);

    const palettePortal = document.createElement("div");
    const paletteDialog = document.createElement("div");
    paletteDialog.setAttribute("role", "dialog");
    paletteDialog.setAttribute("aria-modal", "true");
    paletteDialog.setAttribute("data-command-palette", "true");
    paletteDialog.setAttribute("data-controlled-open", "true");
    const paletteInput = document.createElement("input");
    paletteDialog.append(paletteInput);
    palettePortal.append(paletteDialog);
    makeVisible(paletteDialog);

    document.body.append(appRoot, sheetPortal, palettePortal);
    syncAriaHiddenInert();
    expect(appRoot.inert).toBe(true);
    expect(sheetPortal.inert).toBe(true);

    // Start post-close recovery while the sheet portal is still momentarily inert
    // (simulating a render before Base UI finishes clearing the stacked backdrop).
    const stopGuard = restoreFocusWhenBackgroundInteractive(() => {
      syncAriaHiddenInert();
      if (isActiveFocusInDocumentContent()) return true;
      if (sheetSearchBtn.closest('[inert], [aria-hidden="true"]') !== null) {
        return false;
      }
      return focusElementIfAvailable(sheetSearchBtn);
    });

    try {
      // Closing the stacked palette releases the underlying sheet portal while
      // keeping `#root` inert — the portal observer must restore `sheetSearchBtn`.
      paletteDialog.setAttribute("data-controlled-open", "false");
      syncAriaHiddenInert();
      await Promise.resolve();

      expect(appRoot.inert).toBe(true);
      expect(sheetPortal.inert).toBe(false);
      expect(document.activeElement).toBe(sheetSearchBtn);
    } finally {
      stopGuard();
    }
  });

  it("treats focus inside a closing data-controlled-open='false' Sheet as leaving and restores the sidebar trigger", async () => {
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    const openNavBtn = document.createElement("button");
    openNavBtn.setAttribute("data-sidebar", "trigger");
    openNavBtn.textContent = "Open navigation";
    appRoot.append(openNavBtn);
    makeVisible(openNavBtn);

    const sheetPortal = document.createElement("div");
    const sheetDialog = document.createElement("div");
    sheetDialog.setAttribute("role", "dialog");
    sheetDialog.setAttribute("aria-modal", "true");
    sheetDialog.setAttribute("data-sidebar", "sidebar");
    sheetDialog.setAttribute("data-controlled-open", "true");
    const sheetSearchBtn = document.createElement("button");
    sheetSearchBtn.textContent = "Search";
    sheetDialog.append(sheetSearchBtn);
    sheetPortal.append(sheetDialog);
    makeVisible(sheetDialog);

    document.body.append(appRoot, sheetPortal);
    syncAriaHiddenInert();
    sheetSearchBtn.focus();
    expect(document.activeElement).toBe(sheetSearchBtn);
    expect(appRoot.inert).toBe(true);

    // Controlled Sheet begins closing (`data-controlled-open="false"`) while focus
    // is still inside the closing sheet: `isActiveFocusInDocumentContent()` must
    // return false so focus immediately restores to `openNavBtn`.
    sheetDialog.setAttribute("data-controlled-open", "false");
    expect(isActiveFocusInDocumentContent()).toBe(false);

    const stopGuard = restoreFocusWhenBackgroundInteractive(() => {
      syncAriaHiddenInert();
      if (isActiveFocusInDocumentContent()) return true;
      if (appRoot.inert || appRoot.getAttribute("aria-hidden") === "true") {
        return false;
      }
      return focusElementIfAvailable(openNavBtn);
    });

    try {
      await Promise.resolve();
      expect(appRoot.inert).toBe(false);
      expect(document.activeElement).toBe(openNavBtn);
    } finally {
      stopGuard();
    }
  });
});
