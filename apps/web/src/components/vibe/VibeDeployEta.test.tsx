// @vitest-environment happy-dom
import {
  IsoDateTime,
  ProjectId,
  ThreadId,
  VibeReleaseId,
  type VibeReleaseHistoryEntry,
} from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { computeDeployEtaProgress } from "./vibeDeployEta";
import { VibeDeployEtaProgress } from "./VibeDeployEtaProgress";

function makeEntry(overrides?: Partial<VibeReleaseHistoryEntry>): VibeReleaseHistoryEntry {
  return {
    releaseId: VibeReleaseId.make("rel-eta-ui"),
    projectId: ProjectId.make("proj-eta-ui"),
    baseBranch: "main",
    releaseVersion: "v1.4.0",
    status: "shipped",
    autoApproved: true,
    itemIds: [],
    itemTitles: ["Ship ETA UI"],
    landedCommits: ["abc1234"],
    createdAt: IsoDateTime.make("2026-12-19T12:00:00.000Z"),
    shippedAt: IsoDateTime.make("2026-12-19T12:00:00.000Z"),
    deployStatus: "running",
    deployThreadId: ThreadId.make("vibe-deploy:rel-eta-ui:a1"),
    deploySummary: null,
    deployError: null,
    deployStartedAt: IsoDateTime.make("2026-12-19T12:00:00.000Z"),
    deployEstimatedCompletionAt: IsoDateTime.make("2026-12-19T12:20:00.000Z"),
    deployEtaUpdatedAt: IsoDateTime.make("2026-12-19T12:02:00.000Z"),
    deployCompletedAt: null,
    deployFailureAcknowledgedAt: null,
    ...overrides,
  };
}

describe("computeDeployEtaProgress", () => {
  it("returns null when no estimate is set or deployment is not running", () => {
    const nowMs = Date.parse("2026-12-19T12:05:00.000Z");
    expect(
      computeDeployEtaProgress(makeEntry({ deployEstimatedCompletionAt: null }), nowMs),
    ).toBeNull();
    expect(computeDeployEtaProgress(makeEntry({ deployStatus: "succeeded" }), nowMs)).toBeNull();
    expect(computeDeployEtaProgress(makeEntry({ deployStatus: "failed" }), nowMs)).toBeNull();
    expect(computeDeployEtaProgress(makeEntry({ deployStatus: "queued" }), nowMs)).toBeNull();
    expect(computeDeployEtaProgress(makeEntry({ deployStatus: null }), nowMs)).toBeNull();
  });

  it("computes elapsed progress, timezone-formatted ETA, revisions, and overdue state deterministically", () => {
    const entry = makeEntry();
    const at5m = computeDeployEtaProgress(entry, Date.parse("2026-12-19T12:05:00.000Z"), {
      timeZone: "America/New_York",
    });
    expect(at5m).not.toBeNull();
    expect(at5m?.percent).toBe(25);
    expect(at5m?.overdue).toBe(false);
    expect(at5m?.remainingLabel).toBe("~15m left");
    expect(at5m?.summaryLabel).toContain("Est. finish");
    expect(at5m?.formattedEta).toMatch(/7:20\s*AM/i);

    // Same timestamp rendered in UTC formats in viewer timezone.
    const inUtc = computeDeployEtaProgress(entry, Date.parse("2026-12-19T12:05:00.000Z"), {
      timeZone: "UTC",
    });
    expect(inUtc?.formattedEta).toMatch(/12:20\s*PM/i);

    // Revising ETA from 12:20 to 12:40 adjusts elapsed progress from 25% to 13% consistently.
    const revised = computeDeployEtaProgress(
      makeEntry({ deployEstimatedCompletionAt: IsoDateTime.make("2026-12-19T12:40:00.000Z") }),
      Date.parse("2026-12-19T12:05:00.000Z"),
      { timeZone: "UTC" },
    );
    expect(revised?.percent).toBe(13);
    expect(revised?.remainingLabel).toBe("~35m left");

    // Passing ETA switches to explicit overdue / still-running state.
    const overdue = computeDeployEtaProgress(entry, Date.parse("2026-12-19T12:21:00.000Z"), {
      timeZone: "UTC",
    });
    expect(overdue?.overdue).toBe(true);
    expect(overdue?.summaryLabel).toContain("Still running");
    expect(overdue?.summaryLabel).toContain("passed");
  });
});

describe("VibeDeployEtaProgress component with controlled clock", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-19T12:05:00.000Z"));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
  });

  it("renders matching live ETA progress for banner (Done) and card (Deploy) variants, handles revisions, overdue, and clears on terminal state", () => {
    const entry = makeEntry();

    act(() => {
      root.render(
        <div style={{ width: "300px" }}>
          <div data-testid="done-surface">
            <VibeDeployEtaProgress entry={entry} variant="banner" timeZone="UTC" />
          </div>
          <div data-testid="deploy-surface">
            <VibeDeployEtaProgress entry={entry} variant="card" timeZone="UTC" />
          </div>
        </div>,
      );
    });

    const doneSurface = container.querySelector('[data-testid="done-surface"]')!;
    const deploySurface = container.querySelector('[data-testid="deploy-surface"]')!;
    for (const surface of [doneSurface, deploySurface]) {
      expect(surface.querySelector('[data-slot="vibe-deploy-eta-label"]')?.textContent).toContain(
        "Est. finish",
      );
      expect(surface.querySelector('[data-slot="vibe-deploy-eta-meta"]')?.textContent).toContain(
        "~25% est.",
      );
      const bar = surface.querySelector('[role="progressbar"]');
      expect(bar?.getAttribute("aria-valuenow")).toBe("25");
    }

    // Advance clock 5 minutes -> 50% on both surfaces automatically.
    act(() => {
      vi.advanceTimersByTime(5 * 60_000);
    });
    for (const surface of [doneSurface, deploySurface]) {
      expect(surface.querySelector('[data-slot="vibe-deploy-eta-meta"]')?.textContent).toContain(
        "~50% est.",
      );
      expect(surface.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe(
        "50",
      );
    }

    // Revise ETA to 12:40 -> drops cleanly from 50% to 25% (10m of 40m elapsed).
    const revised = makeEntry({
      deployEstimatedCompletionAt: IsoDateTime.make("2026-12-19T12:40:00.000Z"),
    });
    act(() => {
      root.render(
        <div style={{ width: "300px" }}>
          <div data-testid="done-surface">
            <VibeDeployEtaProgress entry={revised} variant="banner" timeZone="UTC" />
          </div>
          <div data-testid="deploy-surface">
            <VibeDeployEtaProgress entry={revised} variant="card" timeZone="UTC" />
          </div>
        </div>,
      );
    });
    for (const surface of [doneSurface, deploySurface]) {
      expect(surface.querySelector('[data-slot="vibe-deploy-eta-meta"]')?.textContent).toContain(
        "~25% est.",
      );
      expect(surface.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe(
        "25",
      );
    }

    // Advance past revised ETA (12:41) -> shows Still running + Estimate expired, no false 100% completion.
    act(() => {
      vi.advanceTimersByTime(31 * 60_000);
    });
    for (const surface of [doneSurface, deploySurface]) {
      expect(
        surface
          .querySelector('[data-slot="vibe-deploy-eta"]')
          ?.getAttribute("data-deploy-eta-state"),
      ).toBe("overdue");
      expect(surface.querySelector('[data-slot="vibe-deploy-eta-label"]')?.textContent).toContain(
        "Still running",
      );
      expect(
        surface.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow"),
      ).toBeNull();
    }

    // Terminal state clears ETA completely on both surfaces.
    const paused = makeEntry({
      deployStatus: "running",
      deployPaused: {
        reason: "usage-limit",
        message: "Deploy Agent paused on a provider usage limit.",
        at: IsoDateTime.make("2026-12-19T12:12:00.000Z"),
      },
      deployEstimatedCompletionAt: IsoDateTime.make("2026-12-19T12:41:00.000Z"),
    });
    expect(computeDeployEtaProgress(paused, Date.parse("2026-12-19T12:15:00.000Z"))).toBeNull();
    const succeeded = makeEntry({
      deployStatus: "succeeded",
      deployEstimatedCompletionAt: null,
      deployCompletedAt: IsoDateTime.make("2026-12-19T12:42:00.000Z"),
    });
    act(() => {
      root.render(
        <div style={{ width: "300px" }}>
          <div data-testid="done-surface">
            <VibeDeployEtaProgress entry={succeeded} variant="banner" timeZone="UTC" />
          </div>
          <div data-testid="deploy-surface">
            <VibeDeployEtaProgress entry={succeeded} variant="card" timeZone="UTC" />
          </div>
        </div>,
      );
    });
    expect(doneSurface.querySelector('[data-slot="vibe-deploy-eta"]')).toBeNull();
    expect(deploySurface.querySelector('[data-slot="vibe-deploy-eta"]')).toBeNull();
  });
});
