// @vitest-environment happy-dom

import {
  createDefaultVibeScheduleDraft,
  draftToVibeSchedule,
  vibeScheduleToDraft,
  type VibeScheduleDraft,
} from "@t3tools/client-runtime/state/vibe-schedule";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { VibeScheduleEditor } from "./VibeScheduleEditor";

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function Harness({
  initial,
  onLatest,
}: {
  readonly initial: VibeScheduleDraft;
  readonly onLatest: (draft: VibeScheduleDraft) => void;
}) {
  const [draft, setDraft] = useState(initial);
  return (
    <VibeScheduleEditor
      draft={draft}
      onChange={(next) => {
        setDraft(next);
        onLatest(next);
      }}
    />
  );
}

describe("VibeScheduleEditor", () => {
  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("switches between one-time, interval, daily, weekly, and cron modes with live preview and validation", async () => {
    let latest = createDefaultVibeScheduleDraft(Date.UTC(2026, 11, 15, 10, 0, 0), "UTC");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <Harness
          initial={latest}
          onLatest={(next) => {
            latest = next;
          }}
        />,
      );
    });

    try {
      const clickButtonByText = async (text: string) => {
        const btn = Array.from(container.querySelectorAll("button")).find(
          (entry) => entry.textContent?.trim() === text,
        );
        expect(btn).toBeTruthy();
        await act(async () => {
          btn!.click();
        });
      };

      // Mode pills stay compact (never inflated to 44px)
      const modeButtons = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[aria-label="Schedule mode"] button'),
      );
      expect(modeButtons.length).toBe(6);
      for (const btn of modeButtons) {
        expect(btn.className).not.toMatch(/\b(?:min-h-11|h-11|size-11)\b/u);
      }

      // Switch to Daily -> shows preview & anti-flood note
      await clickButtonByText("Daily");
      expect(latest.mode).toBe("daily");
      const preview = container.querySelector('[data-slot="vibe-schedule-preview"]');
      expect(preview?.textContent).toContain("Next run:");
      expect(preview?.textContent).toContain("no duplicate queue items");

      // Switch to Weekly -> toggle weekdays
      await clickButtonByText("Weekly");
      expect(latest.mode).toBe("weekly");
      await clickButtonByText("Fri");
      expect(latest.weekdays).toContain(5);

      // Switch to Cron -> invalid cron surfaces alert, preset fixes it
      await clickButtonByText("Cron");
      const cronInput = container.querySelector<HTMLInputElement>(
        'input[aria-label="Cron expression"]',
      );
      expect(cronInput).toBeTruthy();
      await act(async () => {
        setInputValue(cronInput!, "not valid");
      });
      const alert = container.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain("5 fields");

      await clickButtonByText("Weekdays 9 AM");
      expect(latest.cronExpression).toBe("0 9 * * 1-5");
      expect(container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("preserves clean optional startAt when switching between One-time and Interval", async () => {
    const nowMs = Date.UTC(2026, 11, 15, 10, 0, 0);
    const nowIso = "2026-12-15T10:00:00.000Z";
    let latest = createDefaultVibeScheduleDraft(nowMs, "UTC");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    const clickButtonByText = async (text: string) => {
      const btn = Array.from(container.querySelectorAll("button")).find(
        (entry) => entry.textContent?.trim() === text,
      );
      expect(btn).toBeTruthy();
      await act(async () => {
        btn!.click();
      });
    };

    try {
      // Default draft -> Interval -> 15m leaves First run empty and schedules +15m
      await act(async () => {
        root.render(
          <Harness
            initial={latest}
            onLatest={(next) => {
              latest = next;
            }}
          />,
        );
      });
      await clickButtonByText("Interval");
      await clickButtonByText("15m");
      const firstRunInput = container.querySelector<HTMLInputElement>(
        'input[type="datetime-local"]',
      );
      expect(firstRunInput?.value).toBe("");
      const converted = draftToVibeSchedule(latest, nowIso);
      expect(converted.ok).toBe(true);
      if (converted.ok) {
        expect(converted.schedule).toEqual({
          kind: "interval",
          everyMinutes: 15,
          timezone: "UTC",
        });
        expect(converted.nextRunAt).toBe("2026-12-15T10:15:00.000Z");
      }

      // Existing unanchored Interval -> One-time stays valid without red alert
      latest = vibeScheduleToDraft(
        { kind: "interval", everyMinutes: 60, timezone: "UTC" },
        nowMs,
        "UTC",
      );
      await act(async () => {
        root.render(
          <Harness
            key="existing-interval"
            initial={latest}
            onLatest={(next) => {
              latest = next;
            }}
          />,
        );
      });
      await clickButtonByText("One-time");
      expect(container.querySelector('[role="alert"]')).toBeNull();
      const onceInput = container.querySelector<HTMLInputElement>('input[type="datetime-local"]');
      expect(onceInput?.value).toBe("2026-12-15T11:00");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});
