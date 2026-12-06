// @vitest-environment happy-dom
import type { DesktopBridge, DesktopEnvironmentBootstrap } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { notifyDesktopLocalBootstrapsChanged } from "./desktopLocal";
import { useDesktopLocalBootstraps } from "./useDesktopLocalBootstraps";

function renderHookProbe(onValue: (value: ReadonlyArray<DesktopEnvironmentBootstrap>) => void) {
  function Probe() {
    onValue(useDesktopLocalBootstraps());
    return null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  return {
    mount: async () => {
      await act(async () => {
        root.render(<Probe />);
      });
    },
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

describe("useDesktopLocalBootstraps", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete (window as { desktopBridge?: DesktopBridge }).desktopBridge;
  });

  it("schedules zero timers in plain web browsers without desktopBridge", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let latest: ReadonlyArray<DesktopEnvironmentBootstrap> = [];
    const probe = renderHookProbe((value) => {
      latest = value;
    });
    await probe.mount();
    expect(latest).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    await probe.unmount();
  });

  it("uses async IPC without sendSync polling in Electron and reacts to topology notifications", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const wslReady: DesktopEnvironmentBootstrap = {
      id: "wsl:Ubuntu",
      label: "WSL (Ubuntu)",
      runningDistro: "Ubuntu",
      httpBaseUrl: "http://127.0.0.1:4100/",
      wsBaseUrl: "ws://127.0.0.1:4100/",
    };
    const syncSpy = vi.fn(() => []);
    let current: ReadonlyArray<DesktopEnvironmentBootstrap> = [];
    const asyncSpy = vi.fn(async () => current);

    window.desktopBridge = {
      getLocalEnvironmentBootstraps: syncSpy,
      getLocalEnvironmentBootstrapsAsync: asyncSpy,
    } as unknown as DesktopBridge;

    let latest: ReadonlyArray<DesktopEnvironmentBootstrap> = [];
    const probe = renderHookProbe((value) => {
      latest = value;
    });
    await probe.mount();

    expect(syncSpy).not.toHaveBeenCalled();
    expect(asyncSpy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(latest).toEqual([]);

    current = [wslReady];
    await act(async () => {
      notifyDesktopLocalBootstrapsChanged();
      await Promise.resolve();
    });

    expect(syncSpy).not.toHaveBeenCalled();
    expect(asyncSpy).toHaveBeenCalledTimes(2);
    expect(latest).toEqual([wslReady]);
    expect(vi.getTimerCount()).toBe(0);

    await probe.unmount();
  });
});
