// @effect-diagnostics nodeBuiltinImport:off - this test reads sources to assert a
// wiring invariant, which is a build-time concern rather than app runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

const SRC = NodePath.join(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");

const read = (...segments: readonly string[]): string =>
  NodeFS.readFileSync(NodePath.join(SRC, ...segments), "utf8");

describe("splash dismissal must not quit the app", () => {
  it("tags the connecting splash as auxiliary before tracking it", () => {
    const source = read("window", "DesktopWindowOverlays.ts");
    const splashSection = source.slice(source.indexOf("showConnectingSplash"));
    const tagIndex = splashSection.indexOf("markAuxiliary(splash)");
    const trackIndex = splashSection.indexOf("Ref.set(splashWindowRef, Option.some(splash))");
    expect(tagIndex, "the splash should be classified as an auxiliary window").toBeGreaterThan(-1);
    expect(trackIndex).toBeGreaterThan(-1);
    expect(tagIndex).toBeLessThan(trackIndex);
  });

  it("requires the registered main window before quitting", () => {
    const source = read("app", "DesktopLifecycle.ts");
    const call = source.slice(source.indexOf("shouldInterceptWindowCloseForQuit({"));
    const args = call.slice(0, call.indexOf("})"));
    expect(args).toContain("windowIsMain");
    expect(source).toContain("const windowIsMain = electronWindow.isMainWindowId(window.id)");
  });

  it("exposes the tag synchronously, because `close` cannot await a fiber", () => {
    const source = read("electron", "ElectronWindow.ts");
    expect(source).toContain("isAuxiliaryWindowId: (windowId) => auxiliaryWindowIds.has(windowId)");
  });
});
