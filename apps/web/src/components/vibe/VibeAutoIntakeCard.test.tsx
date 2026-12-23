// @vitest-environment happy-dom

import {
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  ThreadId,
  VIBE_INTAKE_THREAD_ID_PREFIX,
  VIBE_TAG_THREAD_ID_PREFIX,
  VibeAutoIntakeRunId,
  type VibeAutoIntakeRun,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    readonly to?: string;
    readonly params?: Record<string, string>;
    readonly children?: ReactNode;
    readonly [key: string]: unknown;
  }) => {
    const href =
      to === "/$environmentId/$threadId" && params?.environmentId && params?.threadId
        ? `/${encodeURIComponent(params.environmentId)}/${encodeURIComponent(params.threadId)}`
        : (to ?? "#");
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
}));

import {
  VibeAutoIntakeCard,
  VibeFailedAutoIntakeCard,
  VibeQueuedAutoIntakeCard,
  describeAutoIntakeFailure,
  describeAutoIntakeStatus,
  formatAutoIntakeFailureTitle,
  formatAutoIntakeTitle,
  selectActiveAutoIntakeThreads,
  selectFailedAutoIntakeRuns,
  selectQueuedAutoIntakeRuns,
  type VibeAutoIntakeThread,
} from "./VibeAutoIntakeCard";

const NOW_MS = Date.parse("2026-12-10T12:00:00.000Z");
const ENV_ID = EnvironmentId.make("env-1");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
        false,
        true,
      ),
    ).toEqual({
      statusLabel: "Cancelled",
      summaryText: "Auto-route cancelled.",
    });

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

function makeFailedRun(
  intakeId: string,
  overrides: Partial<VibeAutoIntakeRun> = {},
): VibeAutoIntakeRun {
  return {
    intakeId: VibeAutoIntakeRunId.make(intakeId),
    projectId: ProjectId.make("proj-1"),
    prompt: "Fix broken header spacing on mobile",
    attachments: [],
    keepWorktree: null,
    modelSelection: null,
    status: "failed",
    failureKind: "turn_failed",
    failureMessage: "Auto-route ran into a problem before routing your request.",
    threadId: ThreadId.make(`${VIBE_INTAKE_THREAD_ID_PREFIX}proj-1:${intakeId}`),
    threadExists: true,
    routedOutcome: null,
    routedItemId: null,
    routedThreadId: null,
    createdAt: IsoDateTime.make("2026-12-10T11:55:00.000Z"),
    updatedAt: IsoDateTime.make("2026-12-10T11:56:00.000Z"),
    ...overrides,
  };
}

describe("selectFailedAutoIntakeRuns", () => {
  it("filters only failed runs and sorts newest failure first with deterministic ID tie-break", () => {
    const older = makeFailedRun("intake-old", {
      updatedAt: IsoDateTime.make("2026-12-10T11:50:00.000Z"),
    });
    const newerA = makeFailedRun("intake-a", {
      updatedAt: IsoDateTime.make("2026-12-10T11:58:00.000Z"),
    });
    const newerB = makeFailedRun("intake-b", {
      updatedAt: IsoDateTime.make("2026-12-10T11:58:00.000Z"),
    });
    const running = makeFailedRun("intake-running", { status: "running" });
    const succeeded = makeFailedRun("intake-ok", { status: "succeeded" });
    const cancelled = makeFailedRun("intake-cancelled", {
      status: "cancelled",
      failureKind: null,
      failureMessage: null,
    });
    const dismissed = makeFailedRun("intake-dismissed", { status: "dismissed" });

    const selected = selectFailedAutoIntakeRuns([
      older,
      running,
      newerB,
      succeeded,
      cancelled,
      newerA,
      dismissed,
    ]);
    expect(selected.map((run) => run.intakeId)).toEqual(["intake-a", "intake-b", "intake-old"]);
    expect(selectFailedAutoIntakeRuns(undefined)).toEqual([]);
  });
});

describe("selectQueuedAutoIntakeRuns", () => {
  it("filters only queued runs and sorts FIFO oldest first with deterministic ID tie-break", () => {
    const first = makeFailedRun("intake-1", {
      status: "queued",
      createdAt: IsoDateTime.make("2026-12-10T11:50:00.000Z"),
    });
    const secondB = makeFailedRun("intake-2b", {
      status: "queued",
      createdAt: IsoDateTime.make("2026-12-10T11:55:00.000Z"),
    });
    const secondA = makeFailedRun("intake-2a", {
      status: "queued",
      createdAt: IsoDateTime.make("2026-12-10T11:55:00.000Z"),
    });
    const running = makeFailedRun("intake-running", { status: "running" });

    expect(
      selectQueuedAutoIntakeRuns([secondB, running, first, secondA]).map((run) => run.intakeId),
    ).toEqual(["intake-1", "intake-2a", "intake-2b"]);
    expect(selectQueuedAutoIntakeRuns(undefined)).toEqual([]);
  });
});

describe("VibeAutoIntakeCard and VibeQueuedAutoIntakeCard on reused Auto-route chat", () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
  });

  afterEach(() => {
    host.remove();
  });

  it("displays the per-request prompt summary instead of the static generic thread title and links to the reused Auto-route chat", async () => {
    const sharedThreadId = ThreadId.make(`${VIBE_INTAKE_THREAD_ID_PREFIX}proj-1`);
    const thread = makeIntakeThread(sharedThreadId, {
      title: "Auto-route chat",
    });
    const activeRun = makeFailedRun("intake-active", {
      status: "running",
      prompt: "Fix broken header spacing on mobile\nExtra details",
      threadId: sharedThreadId,
      failureKind: null,
      failureMessage: null,
    });
    const queuedRun = makeFailedRun("intake-queued", {
      status: "queued",
      prompt: "Investigate slow board scroll",
      threadId: sharedThreadId,
      failureKind: null,
      failureMessage: null,
    });
    const onCancelQueued = vi.fn();

    const root = createRoot(host);
    await act(async () => {
      root.render(
        <div>
          <VibeAutoIntakeCard
            environmentId={ENV_ID}
            thread={thread}
            run={activeRun}
            cancelling={false}
            onSteer={async () => {}}
            onCancel={() => {}}
          />
          <VibeQueuedAutoIntakeCard
            environmentId={ENV_ID}
            run={queuedRun}
            cancelling={false}
            onCancel={onCancelQueued}
          />
        </div>,
      );
    });

    const activeCard = host.querySelector<HTMLElement>('[data-slot="vibe-auto-intake-card"]');
    expect(activeCard?.textContent).toContain("Fix broken header spacing on mobile");
    expect(activeCard?.textContent).not.toContain("Auto-route chat");
    const activeLink = activeCard?.querySelector<HTMLAnchorElement>("a");
    expect(activeLink?.getAttribute("href")).toBe(
      `/${encodeURIComponent(ENV_ID)}/${encodeURIComponent(sharedThreadId)}`,
    );

    const queuedCard = host.querySelector<HTMLElement>(
      '[data-slot="vibe-queued-auto-intake-card"]',
    );
    expect(queuedCard?.textContent).toContain("Investigate slow board scroll");
    expect(queuedCard?.textContent).toContain("Queued");
    const queuedLink = queuedCard?.querySelector<HTMLAnchorElement>("a");
    expect(queuedLink?.getAttribute("href")).toBe(
      `/${encodeURIComponent(ENV_ID)}/${encodeURIComponent(sharedThreadId)}`,
    );
    const cancelBtn = queuedCard?.querySelector<HTMLButtonElement>("button");
    await act(async () => {
      cancelBtn?.click();
    });
    expect(onCancelQueued).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
  });

  it("returns focus to Steer without scrolling the page, after cancelling and after sending", async () => {
    const thread = makeIntakeThread(`${VIBE_INTAKE_THREAD_ID_PREFIX}proj-1`);
    const onSteer = vi.fn(async () => {});
    const root = createRoot(host);
    await act(async () =>
      root.render(
        <VibeAutoIntakeCard
          environmentId={ENV_ID}
          thread={thread}
          cancelling={false}
          onSteer={onSteer}
          onCancel={() => {}}
        />,
      ),
    );
    const trigger = host.querySelector<HTMLButtonElement>(
      'button[aria-label^="Steer Auto-route"]',
    )!;
    const triggerFocus = vi.spyOn(trigger, "focus");
    const field = () => host.querySelector<HTMLTextAreaElement>("textarea");

    await act(async () => trigger.click());
    expect(document.activeElement).toBe(field());
    await act(async () =>
      host.querySelector<HTMLButtonElement>('button[aria-label="Cancel steering"]')!.click(),
    );
    expect(field()).toBeNull();
    expect(document.activeElement).toBe(trigger);

    await act(async () => trigger.click());
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        field()!,
        "Only the phone layout",
      );
      field()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    expect(onSteer).toHaveBeenCalledExactlyOnceWith("turn-1", "Only the phone layout");
    expect(field()).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(triggerFocus.mock.calls).toEqual([[{ preventScroll: true }], [{ preventScroll: true }]]);
    await act(async () => root.unmount());
  });

  it("renders a neutral cancelled state without pending indicator, error messaging, or retry controls during teardown", async () => {
    const sharedThreadId = ThreadId.make(`${VIBE_INTAKE_THREAD_ID_PREFIX}proj-1`);
    const thread = makeIntakeThread(sharedThreadId, {
      title: "Auto-route chat",
    });
    const cancelledRun = makeFailedRun("intake-cancelled-ui", {
      status: "cancelled",
      prompt: "Cancel before item creation",
      threadId: sharedThreadId,
      failureKind: null,
      failureMessage: null,
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(
        <VibeAutoIntakeCard
          environmentId={ENV_ID}
          thread={thread}
          run={cancelledRun}
          cancelling={true}
          onSteer={async () => {}}
          onCancel={() => {}}
        />,
      );
    });

    const card = host.querySelector<HTMLElement>('[data-slot="vibe-auto-intake-card"]');
    expect(card).not.toBeNull();
    expect(card?.getAttribute("data-status")).toBe("cancelled");
    expect(card?.getAttribute("role")).toBeNull();
    expect(card?.className).not.toMatch(/destructive|rose-|sky-/u);
    expect(card?.querySelector(".bg-sky-500")).toBeNull();
    expect(card?.textContent).toContain("Cancel before item creation");
    expect(card?.textContent).not.toContain("Auto-route chat");
    expect(card?.textContent).toContain("Cancelled");
    expect(card?.textContent).toContain("Auto-route cancelled.");
    expect(card?.textContent).not.toContain("Auto-route failed");
    expect(card?.textContent).not.toContain("Retry");
    expect(card?.textContent).not.toContain("Routing…");
    expect(card?.querySelectorAll("button")).toHaveLength(0);
    expect(card?.querySelector("a")?.textContent).toContain("Open chat");

    await act(async () => {
      root.unmount();
    });
  });

  it("clears the pending dot while optimistically cancelling before server confirmation", async () => {
    const sharedThreadId = ThreadId.make(`${VIBE_INTAKE_THREAD_ID_PREFIX}proj-1`);
    const thread = makeIntakeThread(sharedThreadId, {
      title: "Auto-route chat",
    });
    const runningRun = makeFailedRun("intake-cancelling-ui", {
      status: "running",
      prompt: "Stopping this route",
      threadId: sharedThreadId,
      failureKind: null,
      failureMessage: null,
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(
        <VibeAutoIntakeCard
          environmentId={ENV_ID}
          thread={thread}
          run={runningRun}
          cancelling={true}
          onSteer={async () => {}}
          onCancel={() => {}}
        />,
      );
    });

    const card = host.querySelector<HTMLElement>('[data-slot="vibe-auto-intake-card"]');
    expect(card?.getAttribute("data-status")).toBe("cancelling");
    expect(card?.querySelector(".bg-sky-500")).toBeNull();
    expect(card?.textContent).toContain("Cancelling…");
    const buttons = [...(card?.querySelectorAll("button") ?? [])];
    expect(buttons.every((button) => button.disabled)).toBe(true);

    await act(async () => {
      root.unmount();
    });
  });
});

describe("formatAutoIntakeFailureTitle", () => {
  it("uses first non-empty prompt line or attachment count fallback", () => {
    expect(formatAutoIntakeFailureTitle("\n  Fix header bug\nMore details", 0)).toBe(
      "Fix header bug",
    );
    expect(formatAutoIntakeFailureTitle("   ", 1)).toBe("1 image attachment");
    expect(formatAutoIntakeFailureTitle("", 3)).toBe("3 image attachments");
    expect(formatAutoIntakeFailureTitle("", 0)).toBe("Auto-route request");
  });
});

describe("describeAutoIntakeFailure", () => {
  it("distinguishes intact triage chat, missing chat, and no-chat startup failures", () => {
    const withChat = describeAutoIntakeFailure(
      makeFailedRun("with-chat", {
        failureMessage: "Provider quota exceeded.",
        threadId: ThreadId.make(`${VIBE_INTAKE_THREAD_ID_PREFIX}proj-1:c1`),
        threadExists: true,
      }),
    );
    expect(withChat).toEqual({
      reasonText: "Provider quota exceeded.",
      chatFallbackNote: null,
    });

    const noChat = describeAutoIntakeFailure(
      makeFailedRun("no-chat", {
        failureKind: "start_failed",
        failureMessage: "Choose a Builder or Advisor model first.",
        threadId: null,
        threadExists: false,
      }),
    );
    expect(noChat.reasonText).toBe("Choose a Builder or Advisor model first.");
    expect(noChat.chatFallbackNote).toMatch(/No triage chat was started/i);

    const missingChat = describeAutoIntakeFailure(
      makeFailedRun("missing-chat", {
        failureMessage: "  ",
        threadId: ThreadId.make(`${VIBE_INTAKE_THREAD_ID_PREFIX}proj-1:gone`),
        threadExists: false,
      }),
    );
    expect(missingChat.reasonText).toMatch(/could not finish routing/i);
    expect(missingChat.chatFallbackNote).toMatch(/no longer available/i);
  });
});

describe("VibeFailedAutoIntakeCard", () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
  });

  it("renders alert semantics, plain-language reason, attachment count, Open chat link, and triggers Retry/Edit/Dismiss", () => {
    const onRetry = vi.fn();
    const onEditRetry = vi.fn();
    const onDismiss = vi.fn();
    const run = makeFailedRun("ui-with-chat", {
      prompt: "Fix broken dark mode badge contrast",
      failureMessage: "The Auto-route model hit a usage limit. Switch models and retry.",
      attachments: [
        {
          type: "image",
          id: "att-1",
          name: "screenshot.png",
          mimeType: "image/png",
          sizeBytes: 1234,
        },
      ],
      threadExists: true,
    });

    const root = createRoot(host);
    act(() => {
      root.render(
        <VibeFailedAutoIntakeCard
          environmentId={ENV_ID}
          run={run}
          retrying={false}
          dismissing={false}
          onRetry={onRetry}
          onEditRetry={onEditRetry}
          onDismiss={onDismiss}
        />,
      );
    });

    const alert = host.querySelector('[role="alert"][data-slot="vibe-failed-auto-intake-card"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain("Auto-route failed");
    expect(alert?.textContent).toContain("Fix broken dark mode badge contrast");
    expect(alert?.textContent).toContain("1 attachment");
    expect(alert?.textContent).toContain(
      "The Auto-route model hit a usage limit. Switch models and retry.",
    );

    const openChatLink = host.querySelector("a");
    expect(openChatLink?.textContent).toContain("Open chat");
    expect(openChatLink?.getAttribute("href")).toContain(encodeURIComponent(run.threadId!));

    const buttons = [...host.querySelectorAll("button")];
    const retryBtn = buttons.find(
      (button) => button.textContent?.includes("Retry") && !button.textContent?.includes("Edit"),
    );
    const editBtn = buttons.find((button) => button.textContent?.includes("Edit & retry"));
    const dismissBtn = buttons.find((button) => button.textContent?.includes("Dismiss"));
    expect(retryBtn).toBeDefined();
    expect(editBtn).toBeDefined();
    expect(dismissBtn).toBeDefined();

    // Compact controls must not inflate visible surfaces to 44px chrome.
    for (const button of [retryBtn, editBtn, dismissBtn]) {
      expect(button?.className ?? "").not.toMatch(/\b(?:h-11|min-h-11|size-11)\b/u);
    }

    act(() => {
      retryBtn?.click();
      editBtn?.click();
      dismissBtn?.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onEditRetry).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);

    act(() => {
      root.unmount();
    });
  });

  it("omits Open chat and shows a safe fallback note when no intake thread exists", () => {
    const run = makeFailedRun("ui-no-chat", {
      failureKind: "start_failed",
      failureMessage: "Choose a Builder or Advisor model on the board, then try again.",
      threadId: null,
      threadExists: false,
    });

    const root = createRoot(host);
    act(() => {
      root.render(
        <VibeFailedAutoIntakeCard
          environmentId={ENV_ID}
          run={run}
          retrying={false}
          dismissing={false}
          onRetry={() => {}}
          onEditRetry={() => {}}
          onDismiss={() => {}}
        />,
      );
    });

    expect(host.querySelector("a")).toBeNull();
    expect(host.textContent).toContain("No triage chat was started for this attempt.");
    expect(host.textContent).toContain(
      "Choose a Builder or Advisor model on the board, then try again.",
    );

    act(() => {
      root.unmount();
    });
  });

  it("preserves error messaging and retry controls for genuine uncancelled no_routing_result failures", () => {
    const onRetry = vi.fn();
    const run = makeFailedRun("ui-no-result", {
      prompt: "Uncancelled route with no match",
      failureKind: "no_routing_result",
      failureMessage:
        "Auto-route finished without creating or matching a Vibe item. Open the chat for details, or retry or edit your request.",
      threadExists: true,
    });

    const root = createRoot(host);
    act(() => {
      root.render(
        <VibeFailedAutoIntakeCard
          environmentId={ENV_ID}
          run={run}
          retrying={false}
          dismissing={false}
          onRetry={onRetry}
          onEditRetry={() => {}}
          onDismiss={() => {}}
        />,
      );
    });

    const alert = host.querySelector('[role="alert"][data-slot="vibe-failed-auto-intake-card"]');
    expect(alert?.getAttribute("data-failure-kind")).toBe("no_routing_result");
    expect(alert?.textContent).toContain("Auto-route failed");
    expect(alert?.textContent).toContain(
      "Auto-route finished without creating or matching a Vibe item.",
    );
    const retryBtn = [...host.querySelectorAll("button")].find(
      (button) => button.textContent?.includes("Retry") && !button.textContent?.includes("Edit"),
    );
    expect(retryBtn).toBeDefined();
    act(() => {
      retryBtn?.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);

    act(() => {
      root.unmount();
    });
  });
});
