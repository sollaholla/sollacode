// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { SwitchUsageLockedThreadsDialog } from "./SwitchUsageLockedThreadsDialog";

if (typeof Element !== "undefined" && typeof Element.prototype.getAnimations !== "function") {
  Element.prototype.getAnimations = () => [];
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const clickButton = async (label: string) => {
  const button = [...document.body.querySelectorAll("button")].find(
    (entry) => entry.textContent?.trim() === label,
  );
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error(`Missing button: ${label}`);
  }
  await act(async () => button.click());
};

describe("SwitchUsageLockedThreadsDialog", () => {
  const threads = [
    { id: "thread-a", title: "Acme API", currentModelLabel: "Claude · Opus" },
    { id: "thread-b", title: "Studio Mac docs", currentModelLabel: "Claude · Fable" },
  ] as const;

  it("ticks every usage-locked chat by default and submits the chosen ids", async () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        <SwitchUsageLockedThreadsDialog
          open
          targetModelName="Gemini 4 Neon"
          threads={threads}
          mode="before-switch"
          onConfirm={onConfirm}
          onClose={onClose}
        />,
      );
    });

    expect(document.body.textContent).toContain("Switch other usage-locked chats too?");
    expect(document.body.textContent).toContain("Acme API");
    expect(document.body.textContent).toContain("Claude · Opus");

    await clickButton("Switch 3 chats");
    expect(onConfirm).toHaveBeenCalledWith(["thread-a", "thread-b"]);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("lets the user untick a chat or switch only the current chat", async () => {
    const onConfirm = vi.fn();
    await act(async () => {
      root.render(
        <SwitchUsageLockedThreadsDialog
          open
          targetModelName="Gemini 4 Neon"
          threads={threads}
          mode="before-switch"
          onConfirm={onConfirm}
          onClose={() => undefined}
        />,
      );
    });

    const labels = [...document.body.querySelectorAll("li label")];
    expect(labels).toHaveLength(2);
    await act(async () => {
      labels[1]?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(labels[1]?.querySelector('[role="checkbox"]')?.getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(document.body.textContent).toContain("1 of 2 selected");

    await clickButton("Switch 2 chats");
    expect(onConfirm).toHaveBeenLastCalledWith(["thread-a"]);

    await clickButton("Only this chat");
    expect(onConfirm).toHaveBeenLastCalledWith([]);
  });

  it("uses post-switch labels when the current chat already started", async () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        <SwitchUsageLockedThreadsDialog
          open
          targetModelName="Gemini 4 Neon"
          threads={[threads[0]]}
          mode="after-switch"
          onConfirm={onConfirm}
          onClose={onClose}
        />,
      );
    });

    await clickButton("Switch 1 chat");
    expect(onConfirm).toHaveBeenCalledWith(["thread-a"]);

    await clickButton("Not now");
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
