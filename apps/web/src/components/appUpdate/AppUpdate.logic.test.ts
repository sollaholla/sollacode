import type { AppUpdateStatus } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { getAppUpdatePillView, getAppUpdateRowView } from "./AppUpdate.logic";

const release = {
  version: "9.0.0",
  releaseUrl: "https://example.com/release",
  installable: true,
  sizeBytes: 1_000,
};

const status = (overrides: Partial<AppUpdateStatus> = {}): AppUpdateStatus => ({
  supported: true,
  currentVersion: "1.0.0",
  checking: false,
  checkedAt: "2026-01-01T00:00:00.000Z",
  checkFailed: false,
  release,
  phase: "idle",
  downloadedBytes: 0,
  failure: null,
  ...overrides,
});

describe("getAppUpdatePillView", () => {
  it("shows nothing without a newer release", () => {
    expect(getAppUpdatePillView(status({ release: null }), null)).toBeNull();
  });

  it("stays quiet until one click is left", () => {
    expect(getAppUpdatePillView(status(), null)).toBeNull();
    expect(getAppUpdatePillView(status({ phase: "downloading" }), null)).toBeNull();
    expect(getAppUpdatePillView(status({ phase: "failed" }), null)).toBeNull();
    expect(getAppUpdatePillView(status({ phase: "ready" }), null)?.action).toBe("install");
  });

  it("hides only the dismissed version", () => {
    expect(getAppUpdatePillView(status({ phase: "ready" }), "9.0.0")).toBeNull();
    expect(getAppUpdatePillView(status({ phase: "ready" }), "8.0.0")?.action).toBe("install");
  });

  it("keeps showing an install in progress or a failed restart even when dismissed", () => {
    expect(getAppUpdatePillView(status({ phase: "installing" }), "9.0.0")?.action).toBeNull();
    const failed = getAppUpdatePillView(
      status({ phase: "install-failed", failure: "No installer." }),
      "9.0.0",
    );
    expect(failed?.action).toBe("install");
    expect(failed?.description).toBe("No installer.");
  });

  it("links to the release page where this platform cannot install", () => {
    const view = getAppUpdatePillView(
      status({ release: { ...release, installable: false } }),
      null,
    );
    expect(view?.action).toBe("open-release");
  });
});

describe("getAppUpdateRowView", () => {
  it("keeps the dismissed version reachable", () => {
    expect(getAppUpdateRowView(status()).actions.map((item) => item.action)).toEqual([
      "open-release",
      "download",
    ]);
  });

  it("disables the check while one runs", () => {
    const view = getAppUpdateRowView(status({ release: null, checking: true }));
    expect(view.actions[0]).toMatchObject({ action: "check", disabled: true });
  });

  it("says when the releases page could not be reached", () => {
    expect(getAppUpdateRowView(status({ release: null, checkFailed: true })).description).toContain(
      "Couldn't reach",
    );
  });
});
