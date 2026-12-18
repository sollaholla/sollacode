// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { describeBulkSwitchEffect } from "@t3tools/client-runtime/state/thread-provider-assignments";

import {
  SwitchUsageLockedThreadsDialog,
  type UsageLockedThreadChoice,
} from "./SwitchUsageLockedThreadsDialog";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  if (!("getAnimations" in Element.prototype)) {
    Object.defineProperty(Element.prototype, "getAnimations", {
      configurable: true,
      value: () => [],
    });
  }
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const threads: UsageLockedThreadChoice[] = [
  { id: "a", title: "Fix shader", status: "paused", currentModelLabel: "Claude · Opus 5.5" },
  { id: "b", title: "Deploy web", status: "working", currentModelLabel: "Claude · Opus 4.1" },
  { id: "c", title: "Write tests", status: "idle", currentModelLabel: "Claude · Opus 5.5" },
  { id: "d", title: "Review docs", status: "idle", currentModelLabel: "Claude · Opus 5.5" },
  { id: "e", title: "Release notes", status: "paused", currentModelLabel: "Claude · Opus 5.5" },
  { id: "f", title: "Web deploy fixes", status: "idle", currentModelLabel: "Claude · Opus 5.5" },
];

const rowCheckbox = (title: string) =>
  [...document.querySelectorAll("li label")]
    .find((label) => label.textContent?.includes(title))
    ?.querySelector('[role="checkbox"]') as HTMLElement;
const rowLabel = (title: string) =>
  [...document.querySelectorAll("li label")].find((label) =>
    label.textContent?.includes(title),
  ) as HTMLElement;
const isTicked = (title: string) => rowCheckbox(title).getAttribute("aria-checked") === "true";
const button = (pattern: RegExp) =>
  [...document.querySelectorAll("button")].find((element) =>
    pattern.test(element.textContent?.trim() ?? ""),
  ) as HTMLElement;

it("ticks paused chats by default and confirms exactly what is ticked", async () => {
  const onConfirm = vi.fn();
  await act(async () =>
    root.render(
      <SwitchUsageLockedThreadsDialog
        open
        kind="similar-config"
        targetModelName="GPT-6"
        sourceLabel="Claude · Opus 5.5"
        threads={threads}
        mode="before-switch"
        onConfirm={onConfirm}
        onClose={() => undefined}
      />,
    ),
  );
  expect(isTicked("Fix shader")).toBe(true);
  expect(isTicked("Release notes")).toBe(true);
  expect(isTicked("Deploy web")).toBe(false);
  expect(document.body.textContent).toContain("2 of 6 selected");

  // Filter to idle chats, then select all shown: only idle ones join.
  await act(async () => button(/^Idle 3$/u).click());
  const header = document.querySelector('[aria-label="Select shown chats"]')!.closest("label")!;
  await act(async () => header.click());
  await act(async () => button(/^All 6$/u).click());
  expect(isTicked("Write tests")).toBe(true);
  expect(isTicked("Deploy web")).toBe(false);
  expect(document.body.textContent).toContain("5 of 6 selected");
  expect(document.body.textContent).toContain(
    "2 paused chats resume one at a time, 3 idle chats switch on its next message.",
  );

  await act(async () => button(/^Switch 6 chats$/u).click());
  expect(onConfirm).toHaveBeenCalledWith(["a", "c", "d", "e", "f"]);
});

it("shift-click ticks the range between the last row and this one", async () => {
  const onConfirm = vi.fn();
  await act(async () =>
    root.render(
      <SwitchUsageLockedThreadsDialog
        open
        kind="similar-config"
        targetModelName="GPT-6"
        threads={threads}
        mode="before-switch"
        onConfirm={onConfirm}
        onClose={() => undefined}
      />,
    ),
  );
  await act(async () => rowLabel("Deploy web").click());
  await act(async () => {
    const target = rowLabel("Review docs");
    target.dispatchEvent(new MouseEvent("pointerdown", { shiftKey: true, bubbles: true }));
    target.click();
  });
  expect(["Deploy web", "Write tests", "Review docs"].every(isTicked)).toBe(true);
});

it("filters by every typed word across title and model", async () => {
  await act(async () =>
    root.render(
      <SwitchUsageLockedThreadsDialog
        open
        kind="similar-config"
        targetModelName="GPT-6"
        threads={threads}
        mode="before-switch"
        onConfirm={() => undefined}
        onClose={() => undefined}
      />,
    ),
  );
  const input = document.querySelector('input[type="search"]') as HTMLInputElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, "deploy web");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const titles = [...document.querySelectorAll("li label")].map((label) => label.textContent);
  expect(titles).toHaveLength(2);
  expect(titles.every((title) => /deploy/iu.test(title ?? ""))).toBe(true);
});

it("describes what Switch does by state", () => {
  expect(describeBulkSwitchEffect([{ status: "working" }])).toBe("1 working chat switches now.");
  expect(describeBulkSwitchEffect([])).toBe("No other chats selected.");
});
