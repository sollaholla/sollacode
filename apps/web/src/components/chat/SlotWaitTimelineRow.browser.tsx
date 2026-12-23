import { slotWaitLabel } from "@t3tools/client-runtime/state/slot-wait";
import {
  type OrchestrationThreadSlotWait,
  ProviderInstanceId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "../../index.css";

const navigate = vi.hoisted(() => vi.fn());
const titles = vi.hoisted(
  () =>
    new Map([
      ["holder-a", "Refactor the billing export"],
      ["holder-b", "Nightly dependency check"],
      [
        "holder-c",
        "Rewrite the onboarding guide so that every step fits on one narrow phone screen",
      ],
      ["holder-d", "Check logs (side chat)"],
    ]),
);

vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/entities")>()),
  useThreadTitle: (ref: ScopedThreadRef | null) =>
    ref === null ? null : (titles.get(ref.threadId) ?? null),
}));
vi.mock("../../lib/chatNavigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/chatNavigation")>()),
  useNavigateToChat: () => navigate,
}));

import { MessagesTimeline } from "./MessagesTimeline";
import { buildProps, buildUserTimelineEntry } from "./MessagesTimeline.fixtures";

const providerWait: OrchestrationThreadSlotWait = {
  scope: "provider",
  limit: 6,
  holderCount: 7,
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  holderThreadIds: ["holder-a", "holder-b", "holder-c", "holder-d", "gone"].map((id) =>
    ThreadId.make(id),
  ),
};

it("names the limit and the chats that fill it at phone and desktop widths, without motion", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const task = buildUserTimelineEntry("Write the nightly report");
  const render = (wait: OrchestrationThreadSlotWait | null, dark: boolean) =>
    act(async () => {
      document.documentElement.classList.toggle("dark", dark);
      container.className = "w-full bg-background p-3 text-foreground";
      root.render(
        <div className="mx-auto flex h-80 w-full flex-col">
          <MessagesTimeline
            {...buildProps()}
            resolvedTheme={dark ? "dark" : "light"}
            isWorking
            timelineEntries={[task]}
            newestUserMessageId={task.message.id}
            deliveryReceiptsExpected
            deliveryWaitingForCapacity
            deliveryProviderName="Claude"
            slotHold={{ wait }}
            compactWorkingStatusLabel="Queued"
            workingStatusLabel={slotWaitLabel("Claude", wait)}
          />
        </div>,
      );
    });

  try {
    for (const dark of [false, true]) {
      for (const width of [320, 390, 900]) {
        await page.viewport(width, 420);
        await render(providerWait, dark);
        await expect.poll(() => container.querySelector("[data-slot-wait-row]")).not.toBeNull();
        const row = container.querySelector<HTMLElement>("[data-slot-wait-row]")!;
        expect(row.textContent).toContain("Waiting for a free Claude slot · limit of 6 reached");
        expect(row.textContent).toContain("Another chat");
        expect(row.textContent).toContain("and 2 more");
        expect(row.textContent).not.toContain("(side chat)");
        // Everything wraps inside the row, and holders stay compact.
        expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth + 1);
        const buttons = [...row.querySelectorAll("button")];
        expect(buttons).toHaveLength(4);
        for (const button of buttons) {
          const rect = button.getBoundingClientRect();
          expect(rect.height).toBeLessThanOrEqual(24);
          expect(rect.right).toBeLessThanOrEqual(row.getBoundingClientRect().right + 1);
        }
        // Infinite animations keep the GPU busy for as long as the chat waits.
        expect(
          row
            .parentElement!.getAnimations({ subtree: true })
            .filter((animation) => !(animation instanceof CSSTransition)),
        ).toEqual([]);
        if (import.meta.env.VITE_SLOT_WAIT_SHOTS) {
          // Colours fade when the theme flips; a picture taken midway shows neither theme.
          await Promise.allSettled(
            document
              .getAnimations()
              .filter((animation) => animation instanceof CSSTransition)
              .map((animation) => animation.finished),
          );
          await page.screenshot({
            path: `${import.meta.env.VITE_SLOT_WAIT_SHOTS}/chat-${width}-${dark ? "dark" : "light"}.png`,
          });
        }
      }
    }

    const holder = page.getByRole("button", { name: "Open Refactor the billing export" });
    await userEvent.click(holder);
    expect(navigate).toHaveBeenLastCalledWith({
      environmentId: "environment-local",
      threadId: "holder-a",
    });
    // The next holder is one Tab away.
    await userEvent.keyboard("{Tab}{Enter}");
    expect(navigate).toHaveBeenLastCalledWith({
      environmentId: "environment-local",
      threadId: "holder-b",
    });

    // The limit every provider shares, and a server that gives no detail.
    await render({ ...providerWait, scope: "global", limit: 12, providerInstanceId: null }, false);
    expect(container.querySelector("[data-slot-wait-row]")!.textContent).toContain(
      "Waiting for a free slot · limit of 12 across all providers reached",
    );
    await render(null, false);
    expect(container.querySelector("[data-slot-wait-row]")!.textContent).toBe(
      "Waiting for a free Claude slot",
    );
  } finally {
    document.documentElement.classList.remove("dark");
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
