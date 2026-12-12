import {
  VIBE_INTAKE_THREAD_ID_PREFIX,
  VIBE_TAG_THREAD_ID_PREFIX,
  type ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  describeAutoIntakeStatus,
  formatAutoIntakeTitle,
  selectActiveAutoIntakeThreads,
  type VibeAutoIntakeThread,
} from "./VibeAutoIntakeCard";

const NOW_MS = Date.parse("2026-12-10T12:00:00.000Z");

function makeIntakeThread(
  id: string,
  overrides: Partial<VibeAutoIntakeThread> = {},
): VibeAutoIntakeThread {
  return {
    id: id as ThreadId,
    title: "Auto: Fix sidebar overflow",
    createdAt: "2026-12-10T11:59:00.000Z",
    archivedAt: null,
    session: { status: "running", activeTurnId: "turn-1" },
    latestTurn: {
      startedAt: "2026-12-10T11:59:00.000Z",
      completedAt: null,
    },
    pendingWork: null,
    backgroundTasks: null,
    latestToolSummary: null,
    ...overrides,
  };
}

describe("selectActiveAutoIntakeThreads", () => {
  it("selects only non-archived, actively working vibe-intake threads newest first", () => {
    const older = makeIntakeThread(`${VIBE_INTAKE_THREAD_ID_PREFIX}proj-1:older`, {
      title: "Auto: Older request",
      createdAt: "2026-12-10T11:58:00.000Z",
    });
    const newer = makeIntakeThread(`${VIBE_INTAKE_THREAD_ID_PREFIX}proj-1:newer`, {
      title: "Auto: Newer request",
      createdAt: "2026-12-10T11:59:30.000Z",
      session: null,
      latestTurn: null,
      pendingWork: { state: "pending" },
    });
    const finished = makeIntakeThread(`${VIBE_INTAKE_THREAD_ID_PREFIX}proj-1:done`, {
      session: { status: "ready", activeTurnId: null },
      latestTurn: {
        startedAt: "2026-12-10T11:50:00.000Z",
        completedAt: "2026-12-10T11:51:00.000Z",
      },
    });
    const stopped = makeIntakeThread(`${VIBE_INTAKE_THREAD_ID_PREFIX}proj-1:stopped`, {
      session: { status: "stopped", activeTurnId: null },
      latestTurn: {
        startedAt: "2026-12-10T11:55:00.000Z",
        completedAt: null,
      },
    });
    const archived = makeIntakeThread(`${VIBE_INTAKE_THREAD_ID_PREFIX}proj-1:archived`, {
      archivedAt: "2026-12-10T11:59:50.000Z",
    });
    const autoTag = makeIntakeThread(`${VIBE_TAG_THREAD_ID_PREFIX}proj-1:tag`, {
      title: "Auto-tag board",
    });
    const regular = makeIntakeThread("thread-regular-1", {
      title: "Normal user chat",
    });

    const selected = selectActiveAutoIntakeThreads(
      [older, finished, stopped, archived, autoTag, regular, newer],
      NOW_MS,
    );
    expect(selected.map((thread) => thread.id)).toEqual([newer.id, older.id]);
  });

  it("drops intake threads whose backgroundTasks become stale", () => {
    const withBgTasks = makeIntakeThread(`${VIBE_INTAKE_THREAD_ID_PREFIX}proj-1:bg`, {
      session: { status: "ready", activeTurnId: null },
      latestTurn: {
        startedAt: "2026-12-10T11:50:00.000Z",
        completedAt: "2026-12-10T11:51:00.000Z",
      },
      backgroundTasks: {
        count: 1,
        startedAt: "2026-12-10T11:51:00.000Z",
        lastActivityAt: "2026-12-10T11:59:30.000Z",
      },
    });

    expect(selectActiveAutoIntakeThreads([withBgTasks], NOW_MS)).toHaveLength(1);
    expect(selectActiveAutoIntakeThreads([withBgTasks], NOW_MS + 60 * 60_000)).toHaveLength(0);
  });
});

describe("formatAutoIntakeTitle", () => {
  it("strips a redundant Auto: prefix while preserving normal titles and fallback", () => {
    expect(formatAutoIntakeTitle("Auto: Fix dark mode header")).toBe("Fix dark mode header");
    expect(formatAutoIntakeTitle("auto:   Media request")).toBe("Media request");
    expect(formatAutoIntakeTitle("Investigate queue lag")).toBe("Investigate queue lag");
    expect(formatAutoIntakeTitle("Auto:")).toBe("Auto:");
    expect(formatAutoIntakeTitle("   ")).toBe("Auto-route request");
  });
});

describe("describeAutoIntakeStatus", () => {
  it("reports cancelling, starting, live tool summary, and default routing copy", () => {
    expect(
      describeAutoIntakeStatus(
        {
          session: { status: "running", activeTurnId: "turn-1" },
          pendingWork: null,
          latestToolSummary: "Reading board",
        },
        true,
      ),
    ).toEqual({
      statusLabel: "Cancelling…",
      summaryText: "Stopping Auto-route request…",
    });

    expect(
      describeAutoIntakeStatus(
        { session: null, pendingWork: { state: "pending" }, latestToolSummary: null },
        false,
      ),
    ).toEqual({
      statusLabel: "Starting…",
      summaryText: "Starting triage agent…",
    });

    expect(
      describeAutoIntakeStatus(
        {
          session: { status: "running", activeTurnId: "turn-1" },
          pendingWork: null,
          latestToolSummary: "Checking existing Vibe items",
        },
        false,
      ),
    ).toEqual({
      statusLabel: "Routing…",
      summaryText: "Checking existing Vibe items",
    });

    expect(
      describeAutoIntakeStatus(
        {
          session: { status: "running", activeTurnId: "turn-1" },
          pendingWork: null,
          latestToolSummary: "   ",
        },
        false,
      ),
    ).toEqual({
      statusLabel: "Routing…",
      summaryText: "Matching request to active work or creating a queued item…",
    });
  });
});
