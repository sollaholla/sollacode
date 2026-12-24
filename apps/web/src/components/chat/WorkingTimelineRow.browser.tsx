import { MessageId, TurnId } from "@t3tools/contracts";
import {
  sharedTimelineStatus,
  sharedAgentStatus,
  isSharedTurnActive,
} from "@t3tools/client-runtime/state/queued-turn-promotion";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "../../index.css";

import { MessagesTimeline } from "./MessagesTimeline";
import { buildProps } from "./MessagesTimeline.fixtures";

type MessagesTimelineProps = Parameters<typeof MessagesTimeline>[0];

function buildTimelineProps(overrides: Partial<MessagesTimelineProps> = {}): MessagesTimelineProps {
  return {
    ...buildProps(),
    isWorking: true,
    activeTurnInProgress: true,
    activeTurnStartedAt: new Date(Date.now() - 277_000).toISOString(),
    timelineEntries: [],
    ...overrides,
  };
}

describe("WorkingTimelineRow browser geometry", () => {
  it("keeps long shared status, middot, timer, and Shared Mode on one clean line at narrow and desktop widths", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    const mount = async (
      viewportWidth: number,
      dark: boolean,
      props: Partial<MessagesTimelineProps>,
    ) => {
      await act(async () => {
        await page.viewport(viewportWidth, 360);
        document.documentElement.classList.toggle("dark", dark);
        container.className = "w-full bg-background p-3 text-foreground";
        root.render(
          <div
            data-working-card
            className="mx-auto flex h-40 w-full flex-col rounded-[14px] border border-border bg-card px-3 py-2"
          >
            <MessagesTimeline
              {...buildTimelineProps({
                resolvedTheme: dark ? "dark" : "light",
                ...props,
              })}
            />
          </div>,
        );
      });
    };

    /** Colors fade when the theme changes. A picture taken during that looks washed out. */
    const themeSettled = () =>
      Promise.allSettled(
        document
          .getAnimations()
          .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
          .map((animation) => animation.finished),
      );

    try {
      for (const dark of [true, false]) {
        for (const viewportWidth of [320, 375, 720]) {
          await mount(viewportWidth, dark, {
            sharedModeActive: true,
            workingStatusLabel: "Checking progress with Antigravity",
          });

          await expect
            .poll(() => {
              const row = container.querySelector<HTMLElement>("[data-working-timeline-row]");
              const label = container.querySelector<HTMLElement>("[data-working-status-label]");
              const timerGroup = container.querySelector<HTMLElement>(
                "[data-working-status-timer]",
              );
              const separator = container.querySelector<HTMLElement>(
                "[data-working-status-separator]",
              );
              const sharedModeTrigger = Array.from(
                container.querySelectorAll<HTMLElement>("button"),
              ).find((btn) => btn.textContent?.includes("Shared Mode"));
              return Boolean(
                row &&
                label &&
                timerGroup &&
                separator &&
                sharedModeTrigger &&
                row.getBoundingClientRect().height > 0,
              );
            })
            .toBe(true);

          const row = container.querySelector<HTMLElement>("[data-working-timeline-row]");
          const label = container.querySelector<HTMLElement>("[data-working-status-label]");
          const timerGroup = container.querySelector<HTMLElement>("[data-working-status-timer]");
          const separator = container.querySelector<HTMLElement>("[data-working-status-separator]");
          const sharedModeTrigger = Array.from(
            container.querySelectorAll<HTMLElement>("button"),
          ).find((btn) => btn.textContent?.includes("Shared Mode"));

          expect(row).not.toBeNull();
          expect(label).not.toBeNull();
          expect(timerGroup).not.toBeNull();
          expect(separator).not.toBeNull();
          expect(sharedModeTrigger).not.toBeNull();

          const rowRect = row!.getBoundingClientRect();
          const labelRect = label!.getBoundingClientRect();
          const timerRect = timerGroup!.getBoundingClientRect();
          const sepRect = separator!.getBoundingClientRect();
          const triggerRect = sharedModeTrigger!.getBoundingClientRect();

          // Single-line row height — never wraps timer onto a second line.
          expect(rowRect.height).toBeLessThanOrEqual(32);
          expect(labelRect.height).toBeLessThanOrEqual(24);
          expect(timerRect.height).toBeLessThanOrEqual(24);
          expect(triggerRect.height).toBeLessThanOrEqual(24);

          // Label, separator, timer, and Shared Mode share the same horizontal line.
          const centerY = (r: DOMRect) => r.top + r.height / 2;
          expect(Math.abs(centerY(sepRect) - centerY(timerRect))).toBeLessThanOrEqual(2);
          expect(Math.abs(centerY(labelRect) - centerY(timerRect))).toBeLessThanOrEqual(2);
          expect(Math.abs(centerY(triggerRect) - centerY(timerRect))).toBeLessThanOrEqual(2);

          // Strictly left-to-right with zero overlap and zero horizontal overflow.
          expect(labelRect.right).toBeLessThanOrEqual(sepRect.left + 1);
          expect(sepRect.right).toBeLessThanOrEqual(timerRect.right + 1);
          expect(timerRect.right).toBeLessThanOrEqual(triggerRect.left + 1);
          expect(triggerRect.right).toBeLessThanOrEqual(rowRect.right + 1);
          expect(row!.scrollWidth).toBeLessThanOrEqual(row!.clientWidth + 1);

          if (import.meta.env.VITE_CAPTURE_WORKING_ROW_SHOTS === "1") {
            await themeSettled();
            await page.screenshot({
              path: `../../../../../.solla-cache/working-row-${viewportWidth}-${dark ? "dark" : "light"}.png`,
            });
          }
        }
      }

      // A reconnect can restore shared ownership without a pickup receipt.
      const pickupId = MessageId.make("vibe:resume:example:abc");
      for (const width of [320, 1280])
        for (const dark of [false, true]) {
          const startedAt = new Date(Date.now() - 277000).toISOString();
          const shared = sharedTimelineStatus({
            session: {
              status: "error",
              activeTurnId: null,
              liveSharedTurn: { turnId: TurnId.make("shared"), startedAt, state: "working" },
            },
            activities: [],
            isWorking: false,
            authenticationPaused: false,
            startupPending: true,
            pendingWork: { kind: "startup-resume", state: "executing", since: startedAt },
            newestUserMessageId: pickupId,
          });
          await mount(width, dark, {
            newestUserMessageId: pickupId,
            deliveryReceiptsExpected: true,
            deliveryProviderName: "Antigravity",
            isWorking: shared.working,
            activeTurnStartedAt: shared.startedAt ?? null,
            pendingContinuation: shared.visibleStartupAutoResumePending,
            sharedModeActive: isSharedTurnActive(shared.handoff),
            compactWorkingStatusLabel: shared.compactLabel,
            workingStatusLabel:
              sharedAgentStatus(shared.handoff, "Antigravity") ?? "Auto-resuming thread",
          });
          await expect.poll(() => container.textContent).toContain("Antigravity · Working");
          expect(container.textContent).not.toContain("Auto-resuming");
          const badge = Array.from(container.querySelectorAll("button")).find((b) =>
            b.textContent?.includes("Shared Mode"),
          )!;
          expect(badge.getAttribute("aria-description")).toContain("Shared mode");
          const short = container.querySelector<HTMLElement>("[data-compact-working-status]")!;
          expect(short.getBoundingClientRect().width > 0).toBe(width === 320);
          const status = container.querySelector<HTMLElement>("[data-working-status-label]")!;
          expect(status.scrollWidth).toBeLessThanOrEqual(status.clientWidth + 1);
          await act(async () => badge.focus());
          expect(document.activeElement).toBe(badge);
          await act(async () => badge.blur());
        }

      // Verify non-shared "Received by ... · Working for ..." stays single-line without orphan middot.
      await mount(320, true, {
        sharedModeActive: false,
        workingStatusLabel: null,
        receivedBy: "Antigravity",
      });
      await expect
        .poll(() =>
          Boolean(
            container.querySelector("[data-working-timeline-row]") &&
            container.querySelector("[data-working-received-by]") &&
            container.querySelector("[data-working-status-timer]") &&
            container.querySelector("[data-working-status-separator]"),
          ),
        )
        .toBe(true);
      const row = container.querySelector<HTMLElement>("[data-working-timeline-row]")!;
      const received = container.querySelector<HTMLElement>("[data-working-received-by]")!;
      const timerGroup = container.querySelector<HTMLElement>("[data-working-status-timer]")!;
      const separator = container.querySelector<HTMLElement>("[data-working-status-separator]")!;
      const rowRect = row.getBoundingClientRect();
      const receivedRect = received.getBoundingClientRect();
      const timerRect = timerGroup.getBoundingClientRect();
      const sepRect = separator.getBoundingClientRect();
      const centerY = (r: DOMRect) => r.top + r.height / 2;
      expect(rowRect.height).toBeLessThanOrEqual(32);
      expect(Math.abs(centerY(receivedRect) - centerY(timerRect))).toBeLessThanOrEqual(2);
      expect(Math.abs(centerY(sepRect) - centerY(timerRect))).toBeLessThanOrEqual(2);
      expect(receivedRect.right).toBeLessThanOrEqual(sepRect.left + 1);
      expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth + 1);

      // Verify plain non-shared "Working for ..." renders without separator or Shared Mode.
      await mount(320, false, {
        sharedModeActive: false,
        workingStatusLabel: null,
        receivedBy: null,
      });
      await expect.poll(() => container.textContent ?? "").toContain("Working for");
      expect(container.querySelector("[data-working-status-separator]")).toBeNull();
      expect(container.textContent).not.toContain("Shared Mode");

      // Verify Move to front button renders when queued behind others and triggers callback, then hides when not promotable.
      const onPromote = vi.fn();
      await mount(720, true, {
        sharedModeActive: false,
        workingStatusLabel: "Queued (#3 of 5) · Antigravity is busy (6/6 slots)",
        canPromoteCapacityQueue: true,
        isPromotingCapacityQueue: false,
        onPromoteCapacityQueue: onPromote,
      });
      await expect
        .poll(() =>
          container.querySelector<HTMLButtonElement>("[data-promote-capacity-queue-button]"),
        )
        .not.toBeNull();
      const promoteBtn = container.querySelector<HTMLButtonElement>(
        "[data-promote-capacity-queue-button]",
      );
      expect(promoteBtn).not.toBeNull();
      expect(promoteBtn?.textContent).toContain("Move to front");
      await act(async () => {
        promoteBtn!.click();
      });
      expect(onPromote).toHaveBeenCalledTimes(1);

      await mount(720, true, {
        sharedModeActive: false,
        workingStatusLabel: "Queued (#1 of 5) · Antigravity is busy (6/6 slots)",
        canPromoteCapacityQueue: false,
        onPromoteCapacityQueue: undefined,
      });
      await expect
        .poll(() => container.querySelector("[data-promote-capacity-queue-button]"))
        .toBeNull();

      // Work paused to save usage is started from the same place, on one line down to a phone.
      for (const dark of [true, false]) {
        for (const viewportWidth of [320, 430, 720]) {
          await mount(viewportWidth, dark, {
            sharedModeActive: false,
            compactWorkingStatusLabel: "Paused",
            workingStatusLabel: "Queued (#1 of 5) · Paused to save usage for your chats",
            deliveryCapacityWait: {
              limit: 6,
              queuePosition: 1,
              queueTotal: 5,
              activeCount: 1,
              providerInstanceId: "claude",
              savingUsage: true,
            },
            canPromoteCapacityQueue: true,
            onPromoteCapacityQueue: onPromote,
          });
          await expect
            .poll(
              () =>
                container.querySelector("[data-promote-capacity-queue-button]")?.textContent ?? "",
            )
            .toBe("Start now");
          const pausedRow = container.querySelector<HTMLElement>("[data-working-timeline-row]")!;
          const startButton = container.querySelector<HTMLElement>(
            "[data-promote-capacity-queue-button]",
          )!;
          expect(pausedRow.getBoundingClientRect().height).toBeLessThanOrEqual(32);
          expect(pausedRow.scrollWidth).toBeLessThanOrEqual(pausedRow.clientWidth + 1);
          const reason = pausedRow.querySelector<HTMLElement>("[data-working-status-label]")!;
          expect(reason.scrollWidth).toBeLessThanOrEqual(reason.clientWidth + 1);
          expect(startButton.getBoundingClientRect().height).toBeLessThanOrEqual(26);
          expect(startButton.getBoundingClientRect().right).toBeLessThanOrEqual(
            pausedRow.getBoundingClientRect().right + 1,
          );
          if (import.meta.env.VITE_CAPTURE_WORKING_ROW_SHOTS === "1") {
            await themeSettled();
            await page.screenshot({
              path: `../../../../../.solla-cache/paused-row-${viewportWidth}-${dark ? "dark" : "light"}.png`,
            });
          }
        }
      }
    } finally {
      document.documentElement.classList.remove("dark");
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
