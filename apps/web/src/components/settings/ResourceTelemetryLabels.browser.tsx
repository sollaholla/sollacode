import "../../index.css";

import type { ResourceTelemetryProcess, ResourceTelemetryProcessSummary } from "@t3tools/contracts";
import { CpuIcon } from "lucide-react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { EMPTY_USAGE } from "../../orchestrator/usageTracking";
import { StatBlock, StatsGrid } from "./DiagnosticsPrimitives";
import { OrchestratorUsageView } from "./OrchestratorUsageView";
import { IconStat } from "./ResourceTelemetryPrimitives";
import { HistoryProcessTable, ProcessTable } from "./ResourceTelemetryTables";

const processes: ReadonlyArray<ResourceTelemetryProcess> = [];
const summaries: ReadonlyArray<ResourceTelemetryProcessSummary> = [];
const TILE_LABELS = ["Resident memory", "Read throughput", "Write throughput"];

/** How many lines an element's own text takes. */
function lineCount(element: Element): number {
  const range = document.createRange();
  range.selectNodeContents(element);
  return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
}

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
