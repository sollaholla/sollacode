// @vitest-environment happy-dom
import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { ComposerTabThumbnail } from "./ComposerTabThumbnail";

const { capture } = vi.hoisted(() => ({ capture: vi.fn() }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => capture }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  capture.mockReset();
});

it("shows one frame of the highlighted tab, without selecting it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  capture.mockResolvedValue({ _tag: "Success", value: { screenshot: { data: "cGhvdG8=" } } });
  const element = document.createElement("div");
  const root = createRoot(element);
  try {
    await act(async () =>
      root.render(
        <ComposerTabThumbnail
          environmentId={EnvironmentId.make("env-1")}
          threadId="thread-1"
          tabId="tab-1"
        />,
      ),
    );
    expect(capture).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(capture).toHaveBeenCalledExactlyOnceWith({
      environmentId: "env-1",
      input: { threadId: "thread-1", tabId: "tab-1", thumbnail: true },
    });
    expect(element.querySelector("img")?.getAttribute("src")).toBe(
      "data:image/jpeg;base64,cGhvdG8=",
    );
  } finally {
    await act(async () => root.unmount());
  }
});
