import "@fontsource-variable/inter/index.css";
import "@fontsource-variable/jetbrains-mono/index.css";
import "../../index.css";

import {
  DEFAULT_SHARED_USAGE_BUDGET_CONFIG,
  IsoDateTime,
  NonNegativeInt,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type ResourceTelemetryProcess,
  type ResourceTelemetryProcessSummary,
  type SharedTaskUsageSummary,
  type SharedUsageSnapshot,
} from "@t3tools/contracts";
import { CpuIcon } from "lucide-react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { EMPTY_USAGE } from "../../orchestrator/usageTracking";
import { StatBlock, StatsGrid } from "./DiagnosticsPrimitives";
import { OrchestratorUsageView } from "./OrchestratorUsageView";
import { IconStat } from "./ResourceTelemetryPrimitives";
import { HistoryProcessTable, ProcessTable } from "./ResourceTelemetryTables";
import { SettingsRow } from "./settingsLayout";
import { SharedUsageView } from "./SharedUsageSection";

const processes: ReadonlyArray<ResourceTelemetryProcess> = [];
const summaries: ReadonlyArray<ResourceTelemetryProcessSummary> = [];
const TILE_LABELS = ["Resident memory", "Read throughput", "Write throughput"];

const at = IsoDateTime.make("2026-12-24T10:00:00.000Z");

function sharedTask(host: string, observed: number, estimated: number): SharedTaskUsageSummary {
  return {
    taskKey: `${host}-${observed}-${estimated}`,
    chatId: ThreadId.make("chat-abcdef1234"),
    requestId: TurnId.make("turn-1"),
    hostInstanceId: ProviderInstanceId.make(host),
    provider: ProviderDriverKind.make("codex"),
    status: "completed",
    startedAt: at,
    completedAt: at,
    usage: {
      modelCalls: NonNegativeInt.make(11),
      cachedInputTokens: NonNegativeInt.make(15_000),
      uncachedInputTokens: NonNegativeInt.make(3_600),
      cacheWriteTokens: NonNegativeInt.make(0),
      outputTokens: NonNegativeInt.make(750),
      reasoningTokens: NonNegativeInt.make(0),
      statusPrompts: NonNegativeInt.make(0),
      retries: NonNegativeInt.make(0),
      compactions: NonNegativeInt.make(0),
      weightedUsage: observed,
      estimatedInputTokens: NonNegativeInt.make(0),
      estimatedOutputTokens: NonNegativeInt.make(0),
      estimatedWeightedUsage: estimated,
      origin: "observed",
      unsupportedMetrics: [],
    },
  };
}

function sharedSnapshot(recentTasks: SharedUsageSnapshot["recentTasks"]): SharedUsageSnapshot {
  return {
    schemaVersion: 1,
    generatedAt: at,
    budget: DEFAULT_SHARED_USAGE_BUDGET_CONFIG,
    unitExplanation: "Weighted usage",
    subscriptionQuotaDisclaimer: "Not a subscription quota",
    hosts: [],
    recentTasks,
    alerts: [],
  };
}

/** How many lines an element's own text takes. */
function lineCount(element: Element): number {
  const range = document.createRange();
  range.selectNodeContents(element);
  return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
}

// Text only has its real width in the app's own fonts, which main.tsx loads and a test page doesn't.
beforeAll(async () => {
  for (const family of ["Inter Variable", "JetBrains Mono Variable"]) {
    // An undeclared font gives no faces here, while `document.fonts.check` would still say true.
    expect(await document.fonts.load(`11px "${family}"`), family).not.toHaveLength(0);
  }
});

it.each([320, 360, 375, 390, 412, 430, 1280])(
  "keeps usage labels and table headings whole on one line at %ipx",
  async (width) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await page.viewport(width, 900);
    const container = document.createElement("div");
    // The Settings page leaves a 16px gutter on each side of a phone.
    container.style.width = `${width < 640 ? width - 32 : 968}px`;
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <>
            <ProcessTable processes={processes} signalingKeys={new Set()} onSignal={() => {}} />
            <HistoryProcessTable processes={summaries} />
            <div data-testid="tiles" className="grid grid-cols-2 border">
              {TILE_LABELS.map((label) => (
                <IconStat key={label} icon={<CpuIcon />} label={label} value="1.2 GB" />
              ))}
            </div>
            <div data-testid="stats">
              <StatsGrid>
                <StatBlock label="Samples" value="12" tooltip="How many samples" />
                <StatBlock label="Interval" value="5s" tooltip="Time between samples" />
              </StatsGrid>
            </div>
            <div data-testid="voice">
              <OrchestratorUsageView
                days={[
                  { date: "2026-12-24", model: "gpt-realtime", usage: EMPTY_USAGE, sessions: 1 },
                ]}
                onClear={() => {}}
              />
            </div>
          </>,
        ),
      );

      const wrapped = [...container.querySelectorAll("th, [data-testid=voice] .uppercase")]
        .filter((element) => element.tagName !== "TR" && lineCount(element) > 1)
        .map((element) => element.textContent);
      expect(wrapped).toEqual([]);

      const tiles = [...container.querySelectorAll("[data-testid=tiles] .uppercase > span")];
      const wrappedTiles = tiles.filter((tile) => lineCount(tile) > 1).map((t) => t.textContent);
      // At 320px a tile is narrower than its longest labels, whatever the type size.
      if (width >= 360) expect(wrappedTiles).toEqual([]);

      const cut = [...container.querySelectorAll<HTMLElement>("[data-testid=stats] .truncate")]
        .filter((element) => element.scrollWidth > element.clientWidth)
        .map((element) => element.textContent);
      expect(cut).toEqual([]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  },
);

it.each([320, 360, 368, 375, 390, 412, 430, 1280])(
  "keeps shared usage headings and amounts whole on one line at %ipx",
  async (width) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await page.viewport(width, 900);
    const container = document.createElement("div");
    container.style.width = `${width < 640 ? width - 32 : 896}px`;
    document.body.append(container);
    const root = createRoot(container);
    try {
      for (const host of ["codex", "claudeAgent"]) {
        const snapshot = sharedSnapshot([sharedTask(host, 8_100, 0), sharedTask(host, 0, 8_100)]);
        await act(async () =>
          root.render(
            <SettingsRow
              key={host}
              title="Shared Mode Usage & Budgets"
              description="Usage per task"
            >
              <SharedUsageView
                snapshot={snapshot}
                budget={snapshot.budget}
                onSaveBudget={() => {}}
              />
            </SettingsRow>,
          ),
        );
        const toggle = [...container.querySelectorAll("button")].find((button) =>
          button.textContent?.startsWith("Recent attributed tasks"),
        );
        await act(async () => toggle?.click());

        const [observed, estimated] = [...container.querySelectorAll("td:last-child")];
        expect(observed?.textContent).toMatch(/^8,100\swu$/);
        expect(estimated?.textContent).toMatch(/^8,100\swu \(est\.\)$/);
        const wrapped = [...container.querySelectorAll("th"), observed!]
          .filter((cell) => lineCount(cell) > 1)
          .map((cell) => cell.textContent);
        expect(wrapped).toEqual([]);
        // An estimate may drop its "(est.)" to a second line, but never splits the amount itself.
        expect(lineCount(estimated!)).toBeLessThanOrEqual(2);
      }
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  },
);
