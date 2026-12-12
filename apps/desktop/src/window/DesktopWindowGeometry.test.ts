import { describe, expect, it } from "vite-plus/test";
import { getWindowTitleBarOptions } from "./DesktopWindowGeometry.ts";

describe.each(["darwin", "win32"] as const)("%s native caption", (platform) => {
  it.each([false, true])("keeps the renderer below the native frame (dark=%s)", (dark) => {
    // A hidden title bar lets a top-right dialog close button paint over the
    // Windows close button, even when the workspace header itself has padding.
    expect(getWindowTitleBarOptions(dark, platform)).toEqual({ titleBarStyle: "default" });
  });
});

it("retains the Linux window controls overlay", () => {
  expect(getWindowTitleBarOptions(true, "linux")).toMatchObject({
    titleBarStyle: "hidden",
    titleBarOverlay: { height: 40 },
  });
});
