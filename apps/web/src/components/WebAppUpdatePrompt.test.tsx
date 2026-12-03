// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  appVersion: "0.1.957",
  liveServerVersion: null as string | null,
  reloadWithFreshAppShell: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock("../branding", () => ({
  get APP_VERSION() {
    return mocks.appVersion;
  },
}));

vi.mock("../state/environments", () => ({
  usePrimaryEnvironment: () =>
    mocks.liveServerVersion === null
      ? null
      : {
          serverConfig: {
            environment: {
              serverVersion: mocks.liveServerVersion,
            },
          },
        },
}));

vi.mock("../routes/-rootErrorRecovery.logic", () => ({
  reloadWithFreshAppShell: mocks.reloadWithFreshAppShell,
}));

import { WebAppUpdatePrompt } from "./WebAppUpdatePrompt";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", mocks.fetch);
  window.sessionStorage.clear();
  mocks.appVersion = "0.1.957";
  mocks.liveServerVersion = "0.1.957";
  mocks.reloadWithFreshAppShell.mockReset();
  mocks.fetch.mockReset().mockResolvedValue({
    ok: true,
    json: async () => ({ serverVersion: "0.1.957" }),
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  Reflect.deleteProperty(window, "desktopBridge");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("WebAppUpdatePrompt", () => {
  it("detects an update on iOS PWA pageshow resume without forcing a reload, and reloads with fresh shell when confirmed", async () => {
    await act(async () => root.render(<WebAppUpdatePrompt />));
    expect(document.querySelector('[data-testid="web-app-update-prompt"]')).toBeNull();
    expect(mocks.reloadWithFreshAppShell).not.toHaveBeenCalled();

    // Server updates while the user was away from the installed web app.
    mocks.fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ serverVersion: "0.1.958" }),
    });

    await act(async () => {
      window.dispatchEvent(new Event("pageshow"));
      await Promise.resolve();
      await Promise.resolve();
    });

    const prompt = document.querySelector('[data-testid="web-app-update-prompt"]');
    expect(prompt).not.toBeNull();
    expect(prompt?.textContent).toContain("Update available");
    expect(prompt?.textContent).toContain("v0.1.958");
    // Must not force a reload on its own.
    expect(mocks.reloadWithFreshAppShell).not.toHaveBeenCalled();

    const updateButton = [...prompt!.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Update",
    ) as HTMLButtonElement;
    expect(updateButton).toBeDefined();

    await act(async () => {
      updateButton.click();
      await Promise.resolve();
    });
    expect(mocks.reloadWithFreshAppShell).toHaveBeenCalledTimes(1);
  });

  it("can be dismissed for the current version without reloading", async () => {
    mocks.fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ serverVersion: "0.1.958" }),
    });
    await act(async () => {
      root.render(<WebAppUpdatePrompt />);
      await Promise.resolve();
      await Promise.resolve();
    });

    const dismissButton = document.querySelector(
      'button[aria-label="Dismiss update prompt"]',
    ) as HTMLButtonElement | null;
    expect(dismissButton).not.toBeNull();

    await act(async () => dismissButton!.click());
    expect(document.querySelector('[data-testid="web-app-update-prompt"]')).toBeNull();
    expect(mocks.reloadWithFreshAppShell).not.toHaveBeenCalled();
  });
});
