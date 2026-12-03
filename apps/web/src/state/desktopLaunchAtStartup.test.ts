import type { DesktopBridge, DesktopLaunchAtStartupState } from "@t3tools/contracts";
import * as AsyncResult from "effect/unstable/reactivity/AsyncResult";
import { AtomRegistry } from "effect/unstable/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createDesktopLaunchAtStartupStateAtom,
  hasDesktopLaunchAtStartupBridge,
} from "./desktopLaunchAtStartup";

describe("desktopLaunchAtStartup", () => {
  it("detects when the desktop bridge exposes launch-at-startup methods", () => {
    expect(hasDesktopLaunchAtStartupBridge(undefined)).toBe(false);
    expect(hasDesktopLaunchAtStartupBridge({})).toBe(false);
    expect(
      hasDesktopLaunchAtStartupBridge({
        getLaunchAtStartupState: async () => ({
          supported: true,
          enabled: true,
          disabledBySystem: false,
          unavailableReason: null,
        }),
        setLaunchAtStartupEnabled: async () => ({
          supported: true,
          enabled: true,
          disabledBySystem: false,
          unavailableReason: null,
        }),
      }),
    ).toBe(true);
  });

  it("loads launch-at-startup state through the bridge atom", async () => {
    const expected: DesktopLaunchAtStartupState = {
      supported: true,
      enabled: true,
      disabledBySystem: false,
      unavailableReason: null,
    };
    const getLaunchAtStartupState = vi.fn(async () => expected);
    const bridge: Pick<DesktopBridge, "getLaunchAtStartupState" | "setLaunchAtStartupEnabled"> = {
      getLaunchAtStartupState,
      setLaunchAtStartupEnabled: vi.fn(async () => expected),
    };

    const atom = createDesktopLaunchAtStartupStateAtom(() => bridge);
    const registry = AtomRegistry.make();
    const unmount = registry.mount(atom);

    await vi.waitFor(() => {
      expect(AsyncResult.value(registry.get(atom))).toEqual(
        expect.objectContaining({ _tag: "Some", value: expected }),
      );
    });
    expect(getLaunchAtStartupState).toHaveBeenCalledTimes(1);

    unmount();
    registry.dispose();
  });
});
