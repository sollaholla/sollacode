import { describe, expect, it } from "vite-plus/test";

import {
  antigravityUsageWindowsFromAccountUsage,
  parseAntigravityAccountUsage,
} from "./antigravityUsage.ts";

const WEEK = 7 * 24 * 60 * 60_000;
const FIVE_HOURS = 5 * 60 * 60_000;

describe("Antigravity account usage", () => {
  it("keeps every family's weekly and five-hour windows from native /usage TSV", () => {
    // agy 1.5.12 prints both limits for each family; the five-hour row used to
    // be dropped as a repeat of its family.
    const usage = parseAntigravityAccountUsage(
      [
        "Gemini Models\tWeekly Limit Remaining\t0%\t2026-09-11T18:30:48Z",
        "Gemini Models\tFive Hour Limit Remaining\t98%\t2026-09-09T21:56:48Z",
        "Claude and GPT models\tWeekly Limit Remaining\t100%\t2026-09-17T14:30:07Z",
        "Claude and GPT models\tFive Hour Limit Remaining\t100%\t2026-09-09T22:09:40Z",
        "",
      ].join("\n"),
    );
    expect(usage?.windows).toEqual([
      {
        key: "gemini",
        family: "gemini",
        label: "Gemini · Weekly",
        remainingPercent: 0,
        usedPercent: 100,
        resetsAt: "2026-09-11T18:30:48.000Z",
        windowDurationMs: WEEK,
      },
      {
        key: "gemini:five-hour",
        family: "gemini",
        label: "Gemini · 5-hour",
        remainingPercent: 98,
        usedPercent: 2,
        resetsAt: "2026-09-09T21:56:48.000Z",
        windowDurationMs: FIVE_HOURS,
      },
      {
        key: "claude-gpt",
        family: "claude-gpt",
        label: "Claude and GPT · Weekly",
        remainingPercent: 100,
        usedPercent: 0,
        resetsAt: "2026-09-17T14:30:07.000Z",
        windowDurationMs: WEEK,
      },
      {
        key: "claude-gpt:five-hour",
        family: "claude-gpt",
        label: "Claude and GPT · 5-hour",
        remainingPercent: 100,
        usedPercent: 0,
        resetsAt: "2026-09-09T22:09:40.000Z",
        windowDurationMs: FIVE_HOURS,
      },
    ]);
  });

  it("does not treat a model listing as usage", () => {
    expect(
      parseAntigravityAccountUsage("gemini-3.8-flash-high\tGemini 3.8 Flash (High)"),
    ).toBeNull();
    expect(parseAntigravityAccountUsage("Authentication required")).toBeNull();
  });

  it("reads a structured snapshot the usage bar and guard already understand", () => {
    expect(
      antigravityUsageWindowsFromAccountUsage({
        windows: [
          {
            key: "gemini",
            family: "gemini",
            label: "Gemini",
            remainingPercent: 12.5,
            usedPercent: 87.5,
            resetsAt: "2026-09-11T18:30:48Z",
            windowDurationMs: WEEK,
          },
        ],
      }),
    ).toEqual([
      {
        key: "gemini",
        family: "gemini",
        label: "Gemini",
        remainingPercent: 12.5,
        usedPercent: 87.5,
        resetsAt: "2026-09-11T18:30:48.000Z",
        windowDurationMs: WEEK,
      },
    ]);
  });
});
