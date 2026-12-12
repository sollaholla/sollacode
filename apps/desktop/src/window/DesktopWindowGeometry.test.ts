import { describe, expect, it } from "vite-plus/test";
import { getWindowTitleBarOptions } from "./DesktopWindowGeometry.ts";

describe.each(["darwin", "win32"] as const)("%s native caption", (platform) => {
  it.each([false, true])("keeps the renderer below the native frame (dark=%s)", (dark) => {
    // A hidden title bar lets a top-right dialog close button paint over the
    // Windows close button, even when the workspace header itself has padding.
    expect(getWindowTitleBarOptions(dark, platform)).toEqual({ titleBarStyle: "default" });
  });

  // Frame-to-client offsets from the interactive Electron check. In fullscreen
  // there is no persistent caption, even at the same width as a maximized frame.
  it.each([
    ["minimum", 840, 1],
    ["resized", 940, 1.25],
    ["typical", 1280, 1.5],
    ["maximized", 1920, 2],
    ["fullscreen", 1920, 2],
    ["restored", 940, 1.25],
  ] as const)("%s at %i DIP and %sx display scale", (state, width, scale) => {
    const style = getWindowTitleBarOptions(false, platform).titleBarStyle;
    const caption = state === "fullscreen" ? 0 : platform === "win32" ? 31 : 32;
    const clientTop = style === "default" ? caption : 0;
    const edge = platform === "win32" ? width - 24 : 24;
    const reservedStart = platform === "win32" ? width - 138 : 0;
    const reservedEnd = platform === "win32" ? width : 90;
    for (const size of [32, 36]) {
      // Round outwards so a fractional physical pixel counts as occupied.
      const left = Math.floor((edge - size / 2) * scale);
      const right = Math.ceil((edge + size / 2) * scale);
      const top = Math.floor((clientTop + 24 - size / 2) * scale);
      expect(left).toBeLessThan(reservedEnd * scale);
      expect(right).toBeGreaterThan(reservedStart * scale);
      expect(top).toBeGreaterThanOrEqual(Math.ceil(caption * scale));
    }
  });
});

it("retains the Linux window controls overlay", () => {
  expect(getWindowTitleBarOptions(true, "linux")).toMatchObject({
    titleBarStyle: "hidden",
    titleBarOverlay: { height: 40 },
  });
});
