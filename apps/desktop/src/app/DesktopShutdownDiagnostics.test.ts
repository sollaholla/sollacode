// @effect-diagnostics nodeBuiltinImport:off - Tests inspect files written by native callbacks.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { recordWindowsDesktopShutdown } from "./DesktopShutdownDiagnostics.ts";

describe("Windows shutdown diagnostics", () => {
  let logDir: string;
  let filePath: string;
  beforeEach(() => {
    logDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-shutdown-test-"));
    filePath = NodePath.join(logDir, "desktop-shutdown.ndjson");
  });
  afterEach(() => NodeFS.rmSync(logDir, { recursive: true, force: true }));

  it("writes the popup close and quit source in callback order", () => {
    const environment = { platform: "win32", logDir, appVersion: "1.2.3" } as const;
    recordWindowsDesktopShutdown(environment, {
      event: "preview-popup-close-requested",
      windowId: 4,
      source: "tab-cleanup",
    });
    recordWindowsDesktopShutdown(environment, {
      event: "window-close",
      windowId: 4,
      parentWindowId: null,
      role: "other",
      action: "allow",
    });
    recordWindowsDesktopShutdown(environment, { event: "quit-requested", source: "tray-menu" });
    recordWindowsDesktopShutdown(environment, { event: "before-quit" });

    const rows = NodeFS.readFileSync(filePath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows).toMatchObject([
      { event: "preview-popup-close-requested", windowId: 4, source: "tab-cleanup" },
      { event: "window-close", windowId: 4, role: "other", action: "allow" },
      { event: "quit-requested", source: "tray-menu" },
      { event: "before-quit", pid: process.pid, version: "1.2.3" },
    ]);
  });

  it("keeps one rotated log and tolerates an unavailable log directory", () => {
    const environment = { platform: "win32", logDir, appVersion: "1.2.3" } as const;
    NodeFS.writeFileSync(filePath, "older".repeat(16_384));
    const previousLog = `${filePath}.1`;
    NodeFS.writeFileSync(previousLog, "obsolete");
    recordWindowsDesktopShutdown(environment, { event: "startup" });
    expect(NodeFS.readFileSync(filePath, "utf8")).toContain('"event":"startup"');
    expect(NodeFS.readFileSync(previousLog, "utf8")).toMatch(/^older/);
    expect(() =>
      recordWindowsDesktopShutdown({ ...environment, logDir: filePath }, { event: "before-quit" }),
    ).not.toThrow();
  });
});
