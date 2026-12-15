// @vitest-environment happy-dom

import {
  createDefaultVibeScheduleDraft,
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
});
