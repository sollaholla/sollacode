// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { syncAriaHiddenInert } from "./modalInert";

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
});
