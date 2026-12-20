// @vitest-environment happy-dom

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  retryItem: vi.fn<(args: unknown) => Promise<unknown>>(),
  toastAdd: vi.fn(),
}));

vi.mock("../../../state/vibe", () => ({ vibeEnvironment: { retryItem: "retryItem" } }));
vi.mock("../../../state/use-atom-command", () => ({
  useAtomCommand: () => mocks.retryItem,
}));
vi.mock("../../ui/toast", () => ({ toastManager: { add: mocks.toastAdd } }));

import { TooltipProvider } from "../../ui/tooltip";
import { VibeChatInactiveIndicator } from "./VibeChatInactiveIndicator";

const threadRef = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("vibe-review:item-1"),
};
const reason =
  "This Vibe item needs you before this chat can continue. Its review round is no longer running. Retry the item to continue.";

async function render(props: Parameters<typeof VibeChatInactiveIndicator>[0]) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <TooltipProvider>
        <VibeChatInactiveIndicator {...props} />
      </TooltipProvider>,
    ),
  );
  return {
    host,
    retry: () => [...host.querySelectorAll("button")].find((b) => b.textContent === "Retry item"),
    unmount: () => act(async () => root.unmount()).then(() => host.remove()),
  };
}

describe("VibeChatInactiveIndicator", () => {
  beforeEach(() => {
    mocks.retryItem.mockReset();
    mocks.toastAdd.mockReset();
  });
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("retries the chat's item from the Not sent row", async () => {
    mocks.retryItem.mockResolvedValueOnce({ _tag: "Success", value: {} });
    const view = await render({ remedy: "retry", message: reason, threadRef });
    try {
      expect(view.host.querySelector('[role="status"]')?.getAttribute("aria-label")).toBe(
        `Not sent: ${reason}`,
      );
      await act(async () => view.retry()?.click());
      expect(mocks.retryItem).toHaveBeenCalledWith({
        environmentId: threadRef.environmentId,
        input: { itemId: "item-1" },
      });
      expect(view.retry()).toBeUndefined();
      expect(view.host.textContent).toContain("Item retried");
      expect(mocks.toastAdd).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });

  it("keeps Retry available and shows the board's refusal when the retry fails", async () => {
    mocks.retryItem.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(new Error("Only items that need you can be retried.")),
    });
    const view = await render({ remedy: "retry", message: reason, threadRef });
    try {
      await act(async () => view.retry()?.click());
      expect(mocks.toastAdd).toHaveBeenCalledWith({
        type: "error",
        title: "Could not retry the item",
        description: "Only items that need you can be retried.",
      });
      expect(view.retry()?.disabled).toBe(false);
      expect(view.host.textContent).not.toContain("Item retried");
    } finally {
      await view.unmount();
    }
  });

  it("keeps past waits compact with a focusable explanation", async () => {
    const view = await render({ remedy: "wait", message: reason, threadRef });
    try {
      expect(view.host.textContent).toBe("Not sent");
      const status = view.host.querySelector<HTMLElement>('[role="status"]')!;
      expect(status.tabIndex).toBe(0);
      expect(status.getAttribute("aria-label")).toContain(reason);
      expect(view.retry()).toBeUndefined();
    } finally {
      await view.unmount();
    }
  });
  it("states the reason inline for a finished chat", async () => {
    const remedy = "ended";
    const message = "This Vibe chat's work has ended. The item is finished.";
    const view = await render({ remedy, message, threadRef });
    try {
      expect(view.host.querySelector("button")).toBeNull();
      expect(view.host.querySelector('[role="status"]')?.textContent).toBe(`Not sent. ${message}`);
    } finally {
      await view.unmount();
    }
  });

  it("offers no Retry for a Vibe chat without an item", async () => {
    const view = await render({
      remedy: "retry",
      message: reason,
      threadRef: { ...threadRef, threadId: ThreadId.make("vibe-deploy:release-1") },
    });
    try {
      expect(view.host.querySelector("button")).toBeNull();
      expect(view.host.textContent).toBe(`Not sent. ${reason}`);
    } finally {
      await view.unmount();
    }
  });
});
