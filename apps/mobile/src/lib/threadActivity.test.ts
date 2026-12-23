import {
  buildSollaToolUpdatePrompt,
  SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
} from "@t3tools/shared/sollaToolUpdate";
import { describe, expect, it } from "vite-plus/test";

import {
  EventId,
  MessageId,
  ProjectId,
  PROVIDER_CAPACITY_ACTIVITY_KIND,
  PROVIDER_SHARED_TURN_KIND,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationThread,
  type OrchestrationThreadActivity,
} from "@t3tools/contracts";

import {
  buildThreadFeed,
  derivePendingApprovals,
  derivePendingUserInputs,
  deriveThreadFeedPresentation,
  type ThreadFeedActivity,
  type ThreadFeedEntry,
} from "./threadActivity";

function makeActivity(
  input: Partial<OrchestrationThreadActivity> &
    Pick<OrchestrationThreadActivity, "id" | "kind" | "summary" | "createdAt">,
): OrchestrationThreadActivity {
  return {
    tone: "info",
    payload: {},
    turnId: null,
    ...input,
  };
}

function makeThread(
  input: Partial<OrchestrationThread> & Pick<OrchestrationThread, "id" | "projectId" | "title">,
): OrchestrationThread {
  return {
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: "2026-04-01T00:00:00.000Z",
    updatedAt: "2026-04-01T00:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    messages: [],
    proposedPlans: [],
    activities: [],
    checkpoints: [],
    session: null,
    ...input,
    settledOverride: input.settledOverride ?? null,
    settledAt: input.settledAt ?? null,
  };
}

describe("derivePendingApprovals", () => {
  it("clears a Codex approval whose session no longer knows it", () => {
    const activities = [
      makeActivity({
        id: EventId.make("codex-approval-open"),
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "approval.requested",
        summary: "Command approval requested",
        tone: "approval",
        payload: { requestId: "req-codex-1", requestKind: "command" },
      }),
      makeActivity({
        id: EventId.make("codex-approval-failed"),
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "provider.approval.respond.failed",
        summary: "Provider approval response failed",
        tone: "error",
        payload: {
          requestId: "req-codex-1",
          detail: "Unknown pending Codex approval request: req-codex-1",
        },
      }),
    ];

    expect(derivePendingApprovals(activities)).toEqual([]);
  });
});

describe("buildThreadFeed", () => {
  it("says which limit holds the chat and who fills it, until the work is claimed", () => {
    const createdAt = "2026-04-01T00:00:00.000Z";
    const messageId = MessageId.make("vm-task:nightly");
    const slotWait = {
      scope: "provider",
      limit: 2,
      holderCount: 3,
      providerInstanceId: ProviderInstanceId.make("codex"),
      holderThreadIds: [ThreadId.make("holder-a"), ThreadId.make("holder-b")],
    };
    const held = {
      kind: "active-turn-recovery" as const,
      state: "pending" as const,
      since: createdAt,
    };
    const lastRow = (pendingWork: OrchestrationThread["pendingWork"]) =>
      deriveThreadFeedPresentation(
        buildThreadFeed(
          makeThread({
            id: ThreadId.make("held-thread"),
            projectId: ProjectId.make("project-1"),
            title: "Nightly report",
            messages: [
              {
                id: messageId,
                role: "user",
                text: "Write the report",
                createdAt,
                updatedAt: createdAt,
                turnId: null,
                streaming: false,
              },
            ],
            pendingWork,
          }),
        ),
        null,
        new Set(),
      ).at(-1);
    expect(lastRow({ ...held, waitingFor: "provider-capacity", slotWait })).toMatchObject({
      type: "working",
      label: "Waiting for a free Codex slot · limit of 2 reached",
      slotHold: { wait: slotWait },
    });
    expect(
      lastRow({
        ...held,
        waitingFor: "provider-capacity",
        slotWait: { ...slotWait, scope: "global", limit: 12, providerInstanceId: null },
      }),
    ).toMatchObject({
      label: "Waiting for a free slot · limit of 12 across all providers reached",
    });
    // Claimed, or held by something else: the wait is gone.
    for (const state of ["claimed", "sleeping", "waiting-approval"] as const) {
      expect(lastRow({ ...held, state })).not.toHaveProperty("slotHold");
    }
  });

  it("replaces a capacity wait with a confirmed receipt and clears it on completion", () => {
    const id = ThreadId.make("waiting-thread");
    const createdAt = "2026-04-01T00:00:00.000Z";
    const messageId = MessageId.make("question");
    const turnId = TurnId.make("reply");
    const waiting = makeActivity({
      id: EventId.make("waiting"),
      kind: PROVIDER_CAPACITY_ACTIVITY_KIND,
      createdAt,
      summary: "Waiting",
      payload: { messageId, limit: 1 },
    });
    const delivered = makeActivity({
      id: EventId.make("accepted"),
      kind: "message.delivered",
      createdAt,
      turnId,
      summary: "Delivered",
      payload: { messageId },
    });
    const thread = makeThread({
      id,
      projectId: ProjectId.make("project-1"),
      title: "Waiting",
      messages: [
        {
          id: messageId,
          role: "user",
          text: "Hello",
          createdAt,
          updatedAt: createdAt,
          turnId: null,
          streaming: false,
        },
      ],
      activities: [waiting],
      pendingWork: { kind: "turn", state: "executing", since: createdAt },
    });
    const present = (value: OrchestrationThread) =>
      deriveThreadFeedPresentation(buildThreadFeed(value), null, new Set());
    expect(present(thread).map((row) => row.type)).toEqual(["message", "working"]);
    expect(present(thread).at(-1)).toMatchObject({
      label: "Queued · Codex is busy in another chat",
    });
    const running = makeThread({
      ...thread,
      activities: [waiting, delivered],
      session: {
        threadId: id,
        status: "running",
        providerName: "codex",
        activeTurnId: turnId,
        runtimeMode: "full-access",
        lastError: null,
        updatedAt: createdAt,
      },
    });
    expect(present(running).at(-1)).toMatchObject({ label: "Received by Codex · Working" });
    const restored = {
      ...running,
      activities: [],
      session: {
        ...running.session!,
        status: "error" as const,
        activeTurnId: null,
        liveSharedTurn: { turnId, state: "working" as const, startedAt: createdAt },
      },
      pendingWork: { kind: "startup-resume", state: "executing", since: createdAt },
    };
    expect(present(restored).at(-1)).toMatchObject({
      sharedState: "working",
      label: "Codex · Working",
    });
    const changing = makeActivity({
      id: EventId.make("switching"),
      createdAt,
      turnId,
      kind: PROVIDER_SHARED_TURN_KIND,
      payload: { state: "switching" },
      summary: "Switching",
    });
    expect(present({ ...running, activities: [delivered, changing] }).at(-1)).toMatchObject({
      sharedState: "switching",
      label: expect.stringContaining("Switching to shared settings"),
    });
    expect(present({ ...running, session: null }).some((row) => row.type === "working")).toBe(
      false,
    );
  });

  it("shows saved OpenCode command input and its actual failure status", () => {
    const thread = makeThread({
      id: ThreadId.make("opencode-tools"),
      projectId: ProjectId.make("project-1"),
      title: "OpenCode tools",
      activities: [
        makeActivity({
          id: EventId.make("bash"),
          kind: "tool.completed",
          summary: "bash",
          createdAt: "2026-04-01T00:00:01.000Z",
          payload: {
            itemType: "command_execution",
            title: "bash",
            detail: "test failure output",
            data: {
              tool: "bash",
              state: {
                status: "completed",
                input: { command: "run-tests" },
                output: "test failure output",
                metadata: { exit: 1 },
              },
            },
          },
        }),
      ],
    });
    const [group] = buildThreadFeed(thread);
    expect(group?.type).toBe("activity-group");
    if (group?.type !== "activity-group") throw new Error("Expected tool group");
    expect(group.activities[0]).toMatchObject({ detail: "run-tests", status: "failure" });
    expect(group.activities[0]?.getFullDetail()).toContain("test failure output");
  });

  it("leaves provider failures to the pause card, old rows included", () => {
    const entries = buildThreadFeed(
      makeThread({
        id: ThreadId.make("paused-thread"),
        projectId: ProjectId.make("project-1"),
        title: "Paused",
        activities: [
          makeActivity({
            id: EventId.make("failed-turn"),
            kind: "runtime.error",
            tone: "error",
            summary: "Runtime error",
            createdAt: "2026-04-01T00:00:01.000Z",
          }),
          makeActivity({
            id: EventId.make("old-switch"),
            kind: "provider.failover.completed",
            summary: "usage exhausted · switched to Codex",
            createdAt: "2026-04-01T00:00:01.000Z",
          }),
        ],
      }),
    );
    expect(entries.filter((entry) => entry.type === "activity-group")).toEqual([]);
  });

  it("previews projected image-view rows even when their display path is truncated", () => {
    const path = "/workspace/agents/project/evidence/native-capture/eye-forward-00.png";
    const entries = buildThreadFeed(
      makeThread({
        id: ThreadId.make("thread-projected-image"),
        projectId: ProjectId.make("project-1"),
        title: "Image",
        activities: [
          makeActivity({
            id: EventId.make("projected-image-view"),
            kind: "tool.completed",
            tone: "tool",
            summary: "Image view",
            createdAt: "2026-04-01T00:00:01.000Z",
            payload: {
              itemType: "image_view",
              title: "Image view",
              detail: path.slice(0, 40) + "...",
              data: { files: [{ path }] },
            },
          }),
        ],
      }),
    );
    const group = entries.find((entry) => entry.type === "activity-group");
    expect(group?.type === "activity-group" && group.activities[0]).toMatchObject({
      readImagePath: path,
      readImageSourceActivityId: "projected-image-view",
    });
  });

  it("shows the page a browser snapshot captured in the native feed", () => {
    const jpeg = "/9j/2Q==";
    const entries = buildThreadFeed(
      makeThread({
        id: ThreadId.make("thread-preview-snapshot"),
        projectId: ProjectId.make("project-1"),
        title: "Snapshot",
        activities: [
          makeActivity({
            id: EventId.make("codex-preview-snapshot"),
            kind: "tool.completed",
            tone: "tool",
            summary: "t3-code · preview_snapshot",
            createdAt: "2026-04-01T00:00:01.000Z",
            payload: {
              itemType: "mcp_tool_call",
              title: "t3-code · preview_snapshot",
              data: {
                item: {
                  server: "t3-code",
                  tool: "preview_snapshot",
                  result: { content: [{ type: "image", data: jpeg, mimeType: "image/jpeg" }] },
                },
              },
            },
          }),
        ],
      }),
    );
    const group = entries.find((entry) => entry.type === "activity-group");
    expect(group?.type === "activity-group" && group.activities[0]).toMatchObject({
      snapshotImageSrc: `data:image/jpeg;base64,${jpeg}`,
    });
  });

  it("carries a saved Deep Code ReadImage path into the native feed", () => {
    const path = String.raw`D:\GameProject\Assets\Temp\nf_probe_100.png`;
    const entries = buildThreadFeed(
      makeThread({
        id: ThreadId.make("thread-deepcode-image"),
        projectId: ProjectId.make("project-1"),
        title: "Image",
        activities: [
          makeActivity({
            id: EventId.make("deepcode-read-image"),
            kind: "tool.completed",
            tone: "tool",
            summary: "Image view",
            createdAt: "2026-04-01T00:00:01.000Z",
            payload: {
              itemType: "image_view",
              title: "Image view",
              detail: `ReadImage: ${path}`,
              data: { toolName: "ReadImage", params: path },
            },
          }),
        ],
      }),
    );
    const group = entries.find((entry) => entry.type === "activity-group");
    expect(group?.type === "activity-group" && group.activities[0]).toMatchObject({
      readImagePath: path,
      readImageSourceActivityId: "deepcode-read-image",
    });
  });

  it("carries Muse read-image paths and their authorizing activity into the native feed", () => {
    const entries = buildThreadFeed(
      makeThread({
        id: ThreadId.make("thread-image"),
        projectId: ProjectId.make("project-1"),
        title: "Image",
        activities: [
          makeActivity({
            id: EventId.make("muse-read-image"),
            kind: "tool.completed",
            tone: "tool",
            summary: "Tool",
            createdAt: "2026-04-01T00:00:01.000Z",
            payload: {
              itemType: "dynamic_tool_call",
              title: "Tool",
              detail:
                "Read image file `screenshots/plateau_edge_to_bay.png` as model-visible image output.\nmedia_type: image/png\nsource_bytes: 4173209",
            },
          }),
        ],
      }),
    );
    const group = entries.find((entry) => entry.type === "activity-group");
    expect(group?.type === "activity-group" && group.activities[0]).toMatchObject({
      readImagePath: "screenshots/plateau_edge_to_bay.png",
      readImageSourceActivityId: "muse-read-image",
      summary: "Read image",
    });
  });

  it("carries a thought outside the activity group and splits the tool-call chain", () => {
    // A thought explains the calls around it, so it has to be readable without
    // opening the work disclosure. Grouped with the calls it was folded behind
    // the "N tool calls" toggle and never seen (reported 2026-09-03).
    const turnId = TurnId.make("turn-thought");
    const thread = makeThread({
      id: ThreadId.make("thread-thought"),
      projectId: ProjectId.make("project-1"),
      title: "Thoughts",
      activities: [
        makeActivity({
          id: EventId.make("tool-before"),
          kind: "tool.completed",
          tone: "tool",
          summary: "Read file",
          turnId,
          createdAt: "2026-04-01T00:00:01.000Z",
          payload: { itemType: "dynamic_tool_call", title: "Read file", status: "completed" },
        }),
        makeActivity({
          id: EventId.make("thought"),
          kind: "reasoning.updated",
          summary: "Thinking",
          turnId,
          createdAt: "2026-04-01T00:00:02.000Z",
          payload: {
            itemType: "reasoning",
            detail: "Checking whether the live run cleared preflight.",
          },
        }),
        makeActivity({
          id: EventId.make("tool-after"),
          kind: "tool.completed",
          tone: "tool",
          summary: "Ran command",
          turnId,
          createdAt: "2026-04-01T00:00:03.000Z",
          payload: { itemType: "command_execution", title: "Ran command", status: "completed" },
        }),
      ],
    });

    const feed = buildThreadFeed(thread);

    expect(feed.map((entry) => entry.type)).toEqual([
      "activity-group",
      "thought",
      "activity-group",
    ]);
    const thought = feed.find((entry) => entry.type === "thought");
    expect(thought).toMatchObject({
      turnId,
      text: "Checking whether the live run cleared preflight.",
      folded: false,
    });
  });

  it("shows a picture Antigravity read in its row, as it does for other providers", () => {
    const thread = makeThread({
      id: ThreadId.make("thread-agy-image"),
      projectId: ProjectId.make("project-1"),
      title: "Antigravity image read",
      activities: [
        makeActivity({
          id: EventId.make("antigravity:agy:read-1"),
          kind: "tool.completed",
          tone: "tool",
          summary: "read_file",
          createdAt: "2026-04-01T00:00:02.000Z",
          turnId: TurnId.make("turn-agy"),
          // As Antigravity sends it, and as rows stored before it was read.
          payload: {
            itemType: "dynamic_tool_call",
            title: "read_file",
            data: { name: "read_file", arguments: { Path: "/Users/me/site/out/crops.png" } },
          },
        }),
      ],
    });
    const group = buildThreadFeed(thread).find((entry) => entry.type === "activity-group");
    expect(group?.type === "activity-group" ? group.activities[0] : null).toMatchObject({
      readImagePath: "/Users/me/site/out/crops.png",
    });
  });

  it("merges folded turns with nothing drawn between them into one row", () => {
    const turnIds = ["turn-a", "turn-b", "turn-c"].map((id) => TurnId.make(id));
    const thread = makeThread({
      id: ThreadId.make("thread-merged-folds"),
      projectId: ProjectId.make("project-1"),
      title: "Merged folds",
      activities: turnIds.flatMap((turnId, turn) =>
        [1, 3].map((second) =>
          makeActivity({
            id: EventId.make(`tool-${turnId}-${second}`),
            kind: "tool.completed",
            tone: "tool",
            summary: "Read files",
            createdAt: `2026-04-01T00:00:${turn}${second}.000Z`,
            turnId,
            payload: { title: "Read files", itemType: "file_read", status: "completed" },
          }),
        ),
      ),
    });
    const folds = (expanded: ReadonlyArray<TurnId>) =>
      deriveThreadFeedPresentation(buildThreadFeed(thread), null, new Set(expanded)).flatMap(
        (entry) => (entry.type === "turn-fold" ? [entry] : []),
      );

    const [merged, ...others] = folds([]);
    expect(others).toEqual([]);
    // Keyed by the first turn, so it stays the same row as turns join it.
    expect(merged).toMatchObject({ id: "turn-fold:turn-a", turnIds, expanded: false });
    // It adds up the time of the turns it stands for, and stays one header when opened together.
    expect(merged?.label).toMatch(/^Worked for /);
    const [expandedMerged, ...expandedOthers] = folds(turnIds);
    expect(expandedOthers).toEqual([]);
    expect(expandedMerged).toMatchObject({
      id: "turn-fold:turn-a",
      turnIds,
      expanded: true,
      elapsedMs: merged?.elapsedMs,
    });
    expect(folds([turnIds[0]!]).map((entry) => [entry.turnIds, entry.expanded])).toEqual([
      [[turnIds[0]], true],
      [[turnIds[1], turnIds[2]], false],
    ]);
  });

  it("marks a model's raw thinking as a folded thought", () => {
    const thread = makeThread({
      id: ThreadId.make("thread-folded-thought"),
      projectId: ProjectId.make("project-1"),
      title: "Folded thoughts",
      activities: [
        makeActivity({
          id: EventId.make("folded-thought"),
          kind: "reasoning.updated",
          summary: "Thinking",
          turnId: TurnId.make("turn-folded"),
          createdAt: "2026-04-01T00:00:02.000Z",
          payload: {
            itemType: "reasoning",
            detail: "Reading the build log before touching the linker flags.",
            folded: true,
          },
        }),
      ],
    });

    expect(buildThreadFeed(thread).find((entry) => entry.type === "thought")).toMatchObject({
      folded: true,
      text: "Reading the build log before touching the linker flags.",
    });
  });

  it("leaves titled reasoning in the activity group", () => {
    // A titled reasoning row is a bridge narrating its own state, not the
    // model thinking, so it stays ordinary work.
    const thread = makeThread({
      id: ThreadId.make("thread-runtime-status"),
      projectId: ProjectId.make("project-1"),
      title: "Runtime status",
      activities: [
        makeActivity({
          id: EventId.make("status"),
          kind: "reasoning.updated",
          summary: "Working",
          turnId: TurnId.make("turn-status"),
          createdAt: "2026-04-01T00:00:01.000Z",
          payload: {
            itemType: "reasoning",
            title: "Working",
            detail: "Delivering your message to the browser",
          },
        }),
      ],
    });

    expect(buildThreadFeed(thread).map((entry) => entry.type)).toEqual(["activity-group"]);
  });

  it.each([undefined, "", " \n ", "Thinking"])(
    "omits a placeholder reasoning row with detail %s before grouping",
    (detail) => {
      const thread = makeThread({
        id: ThreadId.make("thread-placeholder"),
        projectId: ProjectId.make("project-1"),
        title: "Placeholder reasoning",
        activities: [
          makeActivity({
            id: EventId.make("placeholder"),
            kind: "reasoning.updated",
            summary: "Thinking",
            turnId: TurnId.make("turn-placeholder"),
            createdAt: "2026-04-01T00:00:01.000Z",
            payload: {
              itemType: "reasoning",
              title: "Thinking",
              ...(detail === undefined ? {} : { detail }),
            },
          }),
        ],
      });

      expect(buildThreadFeed(thread)).toEqual([]);
    },
  );

  it("hides provider usage refresh success activities while keeping other activity rows", () => {
    const thread = makeThread({
      id: ThreadId.make("thread-provider-usage"),
      projectId: ProjectId.make("project-1"),
      title: "Provider usage activity",
      activities: [
        makeActivity({
          id: EventId.make("muse-polling"),
          createdAt: "2026-04-01T00:00:00.000Z",
          kind: "runtime.warning",
          summary:
            "Muse live streaming is unavailable for this saved session. Activity will refresh every five seconds.",
        }),
        makeActivity({
          id: EventId.make("turn-usage"),
          kind: "turn.usage",
          summary: "Turn usage",
          createdAt: "2026-04-01T00:00:01.000Z",
          payload: { provider: "claudeAgent", inputTokens: 10, outputTokens: 5 },
        }),
        makeActivity({
          id: EventId.make("provider-usage"),
          kind: "provider.usage.updated",
          summary: "Provider usage updated",
          createdAt: "2026-04-01T00:00:01.000Z",
          payload: {
            provider: "codex",
            rateLimits: { primary: { usedPercent: 45 } },
          },
        }),
        makeActivity({
          id: EventId.make("runtime-warning"),
          kind: "runtime.warning",
          summary: "Provider request is retrying",
          createdAt: "2026-04-01T00:00:02.000Z",
          tone: "info",
        }),
      ],
    });

    const activitySummaries = buildThreadFeed(thread).flatMap((entry) =>
      entry.type === "activity-group" ? entry.activities.map((activity) => activity.summary) : [],
    );
    expect(activitySummaries).toEqual(["Provider request is retrying"]);
  });

  it("keeps historic work entries attributed to their turns", () => {
    const thread = makeThread({
      id: ThreadId.make("thread-1"),
      projectId: ProjectId.make("project-1"),
      title: "Runtime warning thread",
      latestTurn: {
        turnId: TurnId.make("turn-latest"),
        state: "running",
        requestedAt: "2026-04-01T00:00:00.000Z",
        startedAt: "2026-04-01T00:00:01.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      activities: [
        makeActivity({
          id: EventId.make("activity-old"),
          kind: "runtime.warning",
          summary: "Runtime warning",
          createdAt: "2026-04-01T00:00:02.000Z",
          turnId: TurnId.make("turn-old"),
          payload: {
            message: "Old warning",
          },
        }),
        makeActivity({
          id: EventId.make("activity-latest"),
          kind: "runtime.warning",
          summary: "Runtime warning",
          createdAt: "2026-04-01T00:00:03.000Z",
          turnId: TurnId.make("turn-latest"),
          payload: {
            message: "Latest warning",
          },
        }),
      ],
    });

    const feed = buildThreadFeed(thread);
    expect(feed).toMatchObject([
      {
        type: "activity-group",
        turnId: "turn-old",
        activities: [{ id: "activity-old", turnId: "turn-old" }],
      },
      {
        type: "activity-group",
        turnId: "turn-latest",
        activities: [{ id: "activity-latest", turnId: "turn-latest" }],
      },
    ]);
  });

  it("collapses matching tool lifecycle rows like desktop", () => {
    const thread = makeThread({
      id: ThreadId.make("thread-2"),
      projectId: ProjectId.make("project-1"),
      title: "Collapsed tools",
      latestTurn: {
        turnId: TurnId.make("turn-1"),
        state: "completed",
        requestedAt: "2026-04-01T00:00:00.000Z",
        startedAt: "2026-04-01T00:00:01.000Z",
        completedAt: "2026-04-01T00:00:03.000Z",
        assistantMessageId: null,
      },
      activities: [
        makeActivity({
          id: EventId.make("tool-updated"),
          kind: "tool.updated",
          tone: "tool",
          summary: "Run tests",
          createdAt: "2026-04-01T00:00:01.000Z",
          turnId: TurnId.make("turn-1"),
          payload: {
            title: "Run tests",
            itemType: "command_execution",
            detail: "/bin/zsh -lc 'bun run test'",
          },
        }),
        makeActivity({
          id: EventId.make("tool-completed"),
          kind: "tool.completed",
          tone: "tool",
          summary: "Run tests completed",
          createdAt: "2026-04-01T00:00:02.000Z",
          turnId: TurnId.make("turn-1"),
          payload: {
            title: "Run tests",
            itemType: "command_execution",
            detail: "/bin/zsh -lc 'bun run test'",
          },
        }),
      ],
    });

    const feed = buildThreadFeed(thread);
    const group = feed[0];

    expect(group).toMatchObject({
      type: "activity-group",
    });
    if (!group || group.type !== "activity-group") {
      return;
    }

    expect(group.activities).toHaveLength(1);
    expect(group.activities[0]).toMatchObject({
      id: "tool-completed",
      createdAt: "2026-04-01T00:00:02.000Z",
      turnId: "turn-1",
      summary: "Run tests",
      detail: "bun run test",
      canExpand: true,
      icon: "command",
      toolLike: true,
      status: "success",
    });
    expect(group.activities[0]?.getFullDetail()).toBe("/bin/zsh -lc 'bun run test'");
    expect(group.activities[0]?.getCopyText()).toBe(
      "Run tests\nbun run test\n/bin/zsh -lc 'bun run test'",
    );
  });

  it("keeps MCP inputs available to expanded mobile work rows", () => {
    const turnId = TurnId.make("turn-mcp");
    const thread = makeThread({
      id: ThreadId.make("thread-mcp"),
      projectId: ProjectId.make("project-1"),
      title: "Expandable MCP call",
      latestTurn: {
        turnId,
        state: "completed",
        requestedAt: "2026-04-01T00:00:00.000Z",
        startedAt: "2026-04-01T00:00:01.000Z",
        completedAt: "2026-04-01T00:00:03.000Z",
        assistantMessageId: null,
      },
      activities: [
        makeActivity({
          id: EventId.make("mcp-completed"),
          kind: "tool.completed",
          tone: "tool",
          summary: "Call repository tool",
          createdAt: "2026-04-01T00:00:02.000Z",
          turnId,
          payload: {
            title: "Call repository tool",
            itemType: "mcp_tool_call",
            detail: "repository.search",
            status: "completed",
            data: {
              item: {
                server: "repository",
                tool: "search",
                arguments: { query: "work log" },
              },
            },
          },
        }),
      ],
    });

    const group = buildThreadFeed(thread)[0];
    expect(group).toMatchObject({ type: "activity-group" });
    if (!group || group.type !== "activity-group") {
      return;
    }

    expect(group.activities[0]?.icon).toBe("wrench");
    expect(group.activities[0]?.getFullDetail()).toContain('"query": "work log"');
    expect(group.activities[0]?.getFullDetail()).toContain("repository.search");
  });

  it("defers large tool output expansion until a work row is opened or copied", () => {
    let serializedToolOutputs = 0;
    const activities = Array.from({ length: 5_000 }, (_, index) =>
      makeActivity({
        id: EventId.make(`large-tool-${index}`),
        kind: "tool.completed",
        tone: "tool",
        summary: `Tool ${index}`,
        createdAt: new Date(Date.UTC(2026, 3, 1, 0, 0, index)).toISOString(),
        payload: {
          title: `Tool ${index}`,
          itemType: "mcp_tool_call",
          status: "completed",
          data: {
            item: {
              toJSON: () => {
                serializedToolOutputs += 1;
                return { output: "x".repeat(32_768) };
              },
            },
          },
        },
      }),
    );
    const thread = makeThread({
      id: ThreadId.make("thread-large-tools"),
      projectId: ProjectId.make("project-1"),
      title: "Large tools",
      activities,
    });

    const feed = buildThreadFeed(thread);
    expect(serializedToolOutputs).toBe(0);

    const group = feed[0];
    expect(group).toMatchObject({ type: "activity-group" });
    if (!group || group.type !== "activity-group") {
      return;
    }

    expect(group.activities).toHaveLength(5_000);
    expect(group.activities[0]?.getFullDetail()).toContain('"output"');
    expect(serializedToolOutputs).toBe(1);
    expect(group.activities[0]?.getCopyText()).toContain('"output"');
    expect(serializedToolOutputs).toBe(1);
  });

  it("folds settled turn work while leaving the terminal answer visible", () => {
    const turnId = TurnId.make("turn-1");
    const thread = makeThread({
      id: ThreadId.make("thread-3"),
      projectId: ProjectId.make("project-1"),
      title: "Folded work",
      latestTurn: {
        turnId,
        state: "completed",
        requestedAt: "2026-04-01T00:00:00.000Z",
        startedAt: "2026-04-01T00:00:01.000Z",
        completedAt: "2026-04-01T00:00:18.000Z",
        assistantMessageId: MessageId.make("assistant-final"),
      },
      messages: [
        {
          id: MessageId.make("assistant-commentary"),
          role: "assistant",
          text: "I am checking.",
          turnId,
          streaming: false,
          createdAt: "2026-04-01T00:00:02.000Z",
          updatedAt: "2026-04-01T00:00:03.000Z",
        },
        {
          id: MessageId.make("assistant-final"),
          role: "assistant",
          text: "Done.",
          turnId,
          streaming: false,
          createdAt: "2026-04-01T00:00:17.000Z",
          updatedAt: "2026-04-01T00:00:18.000Z",
        },
      ],
      activities: [
        makeActivity({
          id: EventId.make("tool-completed"),
          kind: "tool.completed",
          tone: "tool",
          summary: "Read files",
          createdAt: "2026-04-01T00:00:05.000Z",
          turnId,
          payload: {
            title: "Read files",
            itemType: "file_read",
            status: "completed",
          },
        }),
      ],
    });

    const feed = buildThreadFeed(thread);
    const collapsed = deriveThreadFeedPresentation(feed, thread.latestTurn, new Set());
    expect(collapsed.map((entry) => entry.id)).toEqual(["turn-fold:turn-1", "assistant-final"]);
    expect(collapsed[0]).toMatchObject({
      type: "turn-fold",
      label: "Worked for 17s",
      expanded: false,
    });

    const expanded = deriveThreadFeedPresentation(feed, thread.latestTurn, new Set([turnId]));
    expect(expanded.map((entry) => entry.id)).toEqual([
      "turn-fold:turn-1",
      "assistant-commentary",
      "tool-completed",
      "assistant-final",
    ]);
  });

  it("merges consecutive plain folds both collapsed and expanded, ignores invisible markers, and splits across unrelated turns", () => {
    const turn1 = TurnId.make("turn-1");
    const turn2 = TurnId.make("turn-2");
    const turnOther = TurnId.make("turn-other");
    const makeToolActivity = (
      id: string,
      turnId: TurnId,
      createdAt: string,
      sourceActivityKind?: string,
    ): ThreadFeedActivity => ({
      ...(sourceActivityKind ? { sourceActivityKind } : {}),
      id,
      createdAt,
      turnId,
      summary: `Tool ${id}`,
      detail: null,
      canExpand: false,
      getFullDetail: () => null,
      getCopyText: () => id,
      icon: "command",
      toolLike: true,
      status: "success",
    });

    const feed: ThreadFeedEntry[] = [
      {
        type: "activity-group",
        id: "g1a",
        createdAt: "2026-04-01T00:00:01.000Z",
        turnId: turn1,
        activities: [makeToolActivity("a1", turn1, "2026-04-01T00:00:01.000Z")],
      },
      {
        type: "activity-group",
        id: "g1b",
        createdAt: "2026-04-01T00:00:03.000Z",
        turnId: turn1,
        activities: [makeToolActivity("a2", turn1, "2026-04-01T00:00:03.000Z")],
      },
      {
        type: "activity-group",
        id: "g-invisible",
        createdAt: "2026-04-01T00:00:04.000Z",
        turnId: null,
        activities: [
          makeToolActivity("m1", turn1, "2026-04-01T00:00:04.000Z", "queue.message-removed"),
        ],
      },
      {
        type: "activity-group",
        id: "g2a",
        createdAt: "2026-04-01T00:00:10.000Z",
        turnId: turn2,
        activities: [makeToolActivity("b1", turn2, "2026-04-01T00:00:10.000Z")],
      },
      {
        type: "activity-group",
        id: "g2b",
        createdAt: "2026-04-01T00:00:14.000Z",
        turnId: turn2,
        activities: [makeToolActivity("b2", turn2, "2026-04-01T00:00:14.000Z")],
      },
    ];

    const collapsed = deriveThreadFeedPresentation(feed, null, new Set());
    expect(collapsed.filter((e) => e.type === "turn-fold")).toMatchObject([
      {
        id: "turn-fold:turn-1",
        turnIds: [turn1, turn2],
        expanded: false,
        label: "Worked for 6.0s",
      },
    ]);

    const expanded = deriveThreadFeedPresentation(feed, null, new Set([turn1, turn2]));
    expect(expanded.filter((e) => e.type === "turn-fold")).toMatchObject([
      { id: "turn-fold:turn-1", turnIds: [turn1, turn2], expanded: true, label: "Worked for 6.0s" },
    ]);

    // Interleaved visible entry from an unrelated (non-mergeable) expanded turn must break the merge chain.
    const interleaved: ThreadFeedEntry[] = [
      {
        type: "activity-group",
        id: "go1",
        createdAt: "2026-04-01T00:00:00.000Z",
        turnId: turnOther,
        activities: [
          makeToolActivity("o1", turnOther, "2026-04-01T00:00:00.000Z"),
          makeToolActivity("o-follow", turnOther, "2026-04-01T00:00:00.500Z", "turn.follow-up"),
        ],
      },
      ...feed.slice(0, 2),
      {
        type: "activity-group",
        id: "go2",
        createdAt: "2026-04-01T00:00:05.000Z",
        turnId: turnOther,
        activities: [makeToolActivity("o2", turnOther, "2026-04-01T00:00:05.000Z")],
      },
      ...feed.slice(3),
    ];
    const expandedInterleaved = deriveThreadFeedPresentation(
      interleaved,
      null,
      new Set([turnOther, turn1, turn2]),
    );
    expect(
      expandedInterleaved.filter((e) => e.type === "turn-fold").map((e) => [e.turnIds, e.expanded]),
    ).toEqual([
      [[turnOther], true],
      [[turn1], true],
      [[turn2], true],
    ]);
  });

  it("measures a steer-superseded turn from its user boundary through trailing work", () => {
    const firstTurnId = TurnId.make("turn-1");
    const secondTurnId = TurnId.make("turn-2");
    const thread = makeThread({
      id: ThreadId.make("thread-steered"),
      projectId: ProjectId.make("project-1"),
      title: "Steered work",
      latestTurn: {
        turnId: secondTurnId,
        state: "running",
        requestedAt: "2026-04-01T00:00:14.000Z",
        startedAt: "2026-04-01T00:00:14.000Z",
        completedAt: null,
        assistantMessageId: MessageId.make("assistant-next"),
      },
      messages: [
        {
          id: MessageId.make("user-1"),
          role: "user",
          text: "Do it once more.",
          turnId: null,
          streaming: false,
          createdAt: "2026-04-01T00:00:00.000Z",
          updatedAt: "2026-04-01T00:00:00.000Z",
        },
        {
          id: MessageId.make("assistant-commentary"),
          role: "assistant",
          text: "Kicking off call 1.",
          turnId: firstTurnId,
          streaming: false,
          createdAt: "2026-04-01T00:00:09.000Z",
          updatedAt: "2026-04-01T00:00:09.000Z",
        },
        {
          id: MessageId.make("user-2"),
          role: "user",
          text: "Actually do 15.",
          turnId: null,
          streaming: false,
          createdAt: "2026-04-01T00:00:14.000Z",
          updatedAt: "2026-04-01T00:00:14.000Z",
        },
        {
          id: MessageId.make("assistant-next"),
          role: "assistant",
          text: "One down - adjusting.",
          turnId: secondTurnId,
          streaming: true,
          createdAt: "2026-04-01T00:00:17.000Z",
          updatedAt: "2026-04-01T00:00:17.000Z",
        },
      ],
      activities: [
        makeActivity({
          id: EventId.make("work-1"),
          kind: "tool.completed",
          tone: "tool",
          summary: "Ran command",
          createdAt: "2026-04-01T00:00:12.000Z",
          turnId: firstTurnId,
          payload: {
            title: "Ran command",
            itemType: "command_execution",
            status: "completed",
          },
        }),
      ],
    });

    const feed = buildThreadFeed(thread);
    const collapsed = deriveThreadFeedPresentation(feed, thread.latestTurn, new Set());
    expect(collapsed.find((entry) => entry.type === "turn-fold")).toMatchObject({
      turnId: firstTurnId,
      label: "Worked for 12s",
    });
  });

  it.each([
    ["turn.follow-up", "Continued with your follow-up after 12s"],
    ["queue.message-send-now", "Paused for your queued message after 12s"],
  ] as const)("holds a turn open after %s until the replacement settles", (kind, label) => {
    const firstTurnId = TurnId.make("turn-1");
    const secondTurnId = TurnId.make("turn-2");
    const thread = makeThread({
      id: ThreadId.make("thread-steered"),
      projectId: ProjectId.make("project-1"),
      title: "Steered work",
      latestTurn: {
        turnId: secondTurnId,
        state: "running",
        requestedAt: "2026-04-01T00:00:14.000Z",
        startedAt: "2026-04-01T00:00:14.000Z",
        completedAt: null,
        assistantMessageId: MessageId.make("assistant-next"),
      },
      messages: [
        {
          id: MessageId.make("user-1"),
          role: "user",
          text: "Do it once more.",
          turnId: null,
          streaming: false,
          createdAt: "2026-04-01T00:00:00.000Z",
          updatedAt: "2026-04-01T00:00:00.000Z",
        },
        {
          id: MessageId.make("assistant-commentary"),
          role: "assistant",
          text: "Kicking off call 1.",
          turnId: firstTurnId,
          streaming: false,
          createdAt: "2026-04-01T00:00:09.000Z",
          updatedAt: "2026-04-01T00:00:09.000Z",
        },
        {
          id: MessageId.make("user-2"),
          role: "user",
          text: "Actually do 15.",
          turnId: null,
          streaming: false,
          createdAt: "2026-04-01T00:00:14.000Z",
          updatedAt: "2026-04-01T00:00:14.000Z",
        },
        {
          id: MessageId.make("assistant-next"),
          role: "assistant",
          text: "One down - adjusting.",
          turnId: secondTurnId,
          streaming: true,
          createdAt: "2026-04-01T00:00:17.000Z",
          updatedAt: "2026-04-01T00:00:17.000Z",
        },
      ],
      activities: [
        makeActivity({
          id: EventId.make("work-1"),
          kind,
          tone: "info",
          summary: "Continuing with your follow-up",
          createdAt: "2026-04-01T00:00:12.000Z",
          turnId: firstTurnId,
          payload: {
            title: "Ran command",
            itemType: "command_execution",
            status: "completed",
          },
        }),
      ],
    });

    const feed = buildThreadFeed(thread);
    // While the turn that replaced it works, the cut-short turn stays open.
    const live = deriveThreadFeedPresentation(
      feed,
      thread.latestTurn,
      new Set(),
      new Set(),
      "2026-04-01T00:00:15.000Z",
    );
    expect(live.some((entry) => entry.type === "turn-fold")).toBe(false);
    expect(
      live.some((entry) => entry.type === "message" && entry.id === "assistant-commentary"),
    ).toBe(true);

    // The gap before the replacement turn has an id: still open.
    const gap = deriveThreadFeedPresentation(
      feed.filter((entry) => entry.id !== "assistant-next"),
      {
        ...thread.latestTurn!,
        turnId: firstTurnId,
        state: "completed",
        completedAt: "2026-04-01T00:00:12.000Z",
      },
      new Set(),
      new Set(),
      "2026-04-01T00:00:14.000Z",
    );
    expect(gap.some((entry) => entry.type === "turn-fold")).toBe(false);

    // Once that work settles it folds, and keeps its own label.
    const settled = deriveThreadFeedPresentation(
      feed.map((entry) =>
        entry.type === "message" && entry.message.streaming
          ? { ...entry, message: { ...entry.message, streaming: false } }
          : entry,
      ),
      { ...thread.latestTurn!, state: "completed", completedAt: "2026-04-01T00:00:20.000Z" },
      new Set(),
    );
    expect(settled.find((entry) => entry.type === "turn-fold")).toMatchObject({
      turnId: firstTurnId,
      label,
    });
  });

  it("keeps an active turn expanded and classifies error-shaped tool output", () => {
    const turnId = TurnId.make("turn-running");
    const thread = makeThread({
      id: ThreadId.make("thread-4"),
      projectId: ProjectId.make("project-1"),
      title: "Running work",
      latestTurn: {
        turnId,
        state: "running",
        requestedAt: "2026-04-01T00:00:00.000Z",
        startedAt: "2026-04-01T00:00:01.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      activities: [
        makeActivity({
          id: EventId.make("tool-failed"),
          kind: "tool.completed",
          tone: "tool",
          summary: "Run command",
          createdAt: "2026-04-01T00:00:05.000Z",
          turnId,
          payload: {
            title: "Run command",
            itemType: "command_execution",
            detail: "zsh: command not found: nope",
            status: "completed",
          },
        }),
      ],
    });

    const feed = buildThreadFeed(thread);
    expect(deriveThreadFeedPresentation(feed, thread.latestTurn, new Set())).toEqual(feed);
    expect(feed[0]).toMatchObject({
      type: "activity-group",
      activities: [{ status: "failure" }],
    });
  });

  it("appends active work as a normal timeline row", () => {
    const startedAt = "2026-04-01T00:00:01.000Z";
    const presented = deriveThreadFeedPresentation([], null, new Set(), new Set(), startedAt);

    expect(presented).toEqual([
      {
        type: "working",
        id: "working-indicator-row",
        createdAt: startedAt,
      },
    ]);
    expect(deriveThreadFeedPresentation(presented, null, new Set())).toEqual([]);
  });

  it("names background tasks still running after the turn settled", () => {
    const startedAt = "2026-04-01T00:00:01.000Z";
    expect(
      deriveThreadFeedPresentation([], null, new Set(), new Set(), null, { count: 3, startedAt }),
    ).toEqual([
      {
        type: "working",
        id: "working-indicator-row",
        createdAt: startedAt,
        label: "3 background tasks running",
      },
    ]);
    // A running turn is the work on screen; it keeps its own elapsed row.
    expect(
      deriveThreadFeedPresentation([], null, new Set(), new Set(), startedAt, {
        count: 3,
        startedAt,
      }),
    ).toEqual([{ type: "working", id: "working-indicator-row", createdAt: startedAt }]);
  });

  it("models work-log overflow as list rows", () => {
    const activity = (
      id: string,
      createdAt: string,
      status: ThreadFeedActivity["status"] = "success",
    ): ThreadFeedActivity => ({
      id,
      createdAt,
      turnId: null,
      summary: `Tool ${id}`,
      detail: null,
      canExpand: false,
      getFullDetail: () => null,
      getCopyText: () => id,
      icon: "command",
      toolLike: true,
      status,
    });
    const feed: ThreadFeedEntry[] = [
      {
        type: "activity-group",
        id: "work-group-1",
        createdAt: "2026-04-01T00:00:01.000Z",
        turnId: null,
        activities: [
          {
            ...activity("activity-1", "2026-04-01T00:00:01.000Z"),
            readImagePath: "/tmp/hidden.png",
            readImageSourceActivityId: "image-receipt",
          },
          activity("activity-neutral", "2026-04-01T00:00:02.000Z", "neutral"),
          activity("activity-2", "2026-04-01T00:00:03.000Z"),
          activity("activity-3", "2026-04-01T00:00:04.000Z"),
        ],
      },
    ];

    const collapsed = deriveThreadFeedPresentation(feed, null, new Set());
    expect(collapsed.map((entry) => entry.id)).toEqual(["activity-3", "work-toggle:work-group-1"]);
    expect(collapsed[1]).toMatchObject({
      type: "work-toggle",
      groupId: "work-group-1",
      hiddenCount: 2,
      images: [{ kind: "file", path: "/tmp/hidden.png", sourceActivityId: "image-receipt" }],
      expanded: false,
    });

    const expanded = deriveThreadFeedPresentation(feed, null, new Set(), new Set(["work-group-1"]));
    expect(expanded.map((entry) => entry.id)).toEqual([
      "activity-1",
      "activity-2",
      "activity-3",
      "work-toggle:work-group-1",
    ]);
    expect(expanded.at(-1)).toMatchObject({
      type: "work-toggle",
      expanded: true,
    });
  });
});

describe("settings transition separators", () => {
  it("updates the settings message with completion and removes only its matching receipt", () => {
    const createdAt = "2026-10-01T22:29:00.149Z";
    const message = {
      id: MessageId.make("settings-change"),
      role: "user" as const,
      text: "Settings updated: gpt-6-astra with high effort. Apply these settings immediately and continue the current task without waiting for another message.",
      createdAt,
      updatedAt: createdAt,
      streaming: false,
      turnId: null,
    };
    const thread = makeThread({
      id: ThreadId.make("settings-thread"),
      projectId: ProjectId.make("project"),
      title: "Settings",
      messages: [message],
    });
    const pending = buildThreadFeed(thread);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ id: message.id, settingsUpdate: { completed: false } });
    const complete = buildThreadFeed({
      ...thread,
      activities: [
        makeActivity({
          id: EventId.make("receipt"),
          kind: "provider.handoff.completed",
          summary: "Switched from Claude to Codex",
          createdAt,
        }),
      ],
    });
    expect(complete).toHaveLength(1);
    expect(complete[0]).toMatchObject({ id: message.id, settingsUpdate: { completed: true } });
  });
});

describe("file edit work-log presentation on mobile", () => {
  it("prioritizes filename-first preview and extracts bounded fileChangeDiff", () => {
    const thread = makeThread({
      id: ThreadId.make("mobile-edit-thread"),
      projectId: ProjectId.make("project"),
      title: "Edits",
      activities: [
        makeActivity({
          id: EventId.make("edit-1"),
          kind: "tool.completed",
          tone: "tool",
          summary: "Edit file",
          createdAt: "2026-04-01T00:00:01.000Z",
          payload: {
            itemType: "file_change",
            title: "Edit file",
            data: {
              name: "edit_file",
              arguments: {
                Path: "/Users/me/repo/crates/core/tests/all/actions.rs",
                Target: "fn before() {}\n",
                Replacement: "fn after() {}\nfn extra() {}\n",
              },
              changes: [{ path: "/Users/me/repo/crates/core/tests/all/actions.rs" }],
            },
          },
        }),
        makeActivity({
          id: EventId.make("edit-noop"),
          kind: "tool.completed",
          tone: "tool",
          summary: "Edit file",
          createdAt: "2026-04-01T00:00:02.000Z",
          payload: {
            itemType: "file_change",
            title: "Edit file",
            data: {
              name: "edit_file",
              arguments: {
                Path: "/Users/me/repo/src/lib.rs",
                Target: "pub fn ok() {}\n",
                Replacement: "pub fn ok() {}\n",
              },
            },
          },
        }),
      ],
    });

    const [group] = buildThreadFeed(thread);
    expect(group?.type).toBe("activity-group");
    if (group?.type !== "activity-group") throw new Error("Expected activity group");

    expect(group.activities[0]).toMatchObject({
      summary: "Edit file",
      isFileChange: true,
      canExpand: true,
      filePreview: {
        fileName: "actions.rs",
        directory: "/Users/me/repo/crates/core/tests/all",
        extraFileCount: 0,
      },
      fileChangeDiff: {
        additions: 2,
        deletions: 1,
      },
    });
    expect(group.activities[1]).toMatchObject({
      summary: "Edit file",
      isFileChange: true,
      canExpand: true,
      filePreview: {
        fileName: "lib.rs",
        directory: "/Users/me/repo/src",
        extraFileCount: 0,
      },
      fileChangeDiff: {
        additions: 0,
        deletions: 0,
        noChanges: true,
      },
    });
  });

  it("does not misclassify Claude Read dynamic_tool_call rows as file edits", () => {
    const thread = makeThread({
      id: ThreadId.make("mobile-read-thread"),
      projectId: ProjectId.make("project"),
      title: "Reads",
      activities: [
        makeActivity({
          id: EventId.make("claude-read-1"),
          kind: "tool.completed",
          tone: "tool",
          summary: "Tool call",
          createdAt: "2026-04-01T00:00:01.000Z",
          payload: {
            itemType: "dynamic_tool_call",
            title: "Tool call",
            detail: 'Read: {"file_path":"/Users/me/repo/src/app.ts"}',
            data: {
              toolName: "Read",
              input: { file_path: "/Users/me/repo/src/app.ts" },
            },
          },
        }),
      ],
    });
    const [group] = buildThreadFeed(thread);
    expect(group?.type).toBe("activity-group");
    if (group?.type !== "activity-group") throw new Error("Expected activity group");
    expect(group.activities[0]).toMatchObject({
      summary: "Tool call",
      detail: 'Read: {"file_path":"/Users/me/repo/src/app.ts"}',
      icon: "hammer",
    });
    expect(group.activities[0]?.fileChangeDiff).toBeUndefined();
    expect(group.activities[0]?.fileChangePaths).toBeUndefined();
    expect(group.activities[0]?.isFileChange).toBeUndefined();
  });

  it("renders solla.tools.updated activities as standalone collapsed chip entries outside activity groups and turn folds", () => {
    const turnId = TurnId.make("turn-tools-mobile");
    const prompt = buildSollaToolUpdatePrompt({
      tools: [
        { name: "present_ship_it", summary: "Show Ship it CTA." },
        { name: "thread_artifact", summary: "Publish durable previews." },
      ],
      hasShellBridge: false,
    });
    const thread = makeThread({
      id: ThreadId.make("mobile-tools-thread"),
      projectId: ProjectId.make("project"),
      title: "Tool updates",
      messages: [
        {
          id: MessageId.make("m-user"),
          role: "user",
          text: "Continue please",
          turnId: null,
          streaming: false,
          createdAt: "2026-04-01T00:00:00.000Z",
          updatedAt: "2026-04-01T00:00:00.000Z",
        },
        {
          id: MessageId.make("m-assistant"),
          role: "assistant",
          text: "All set.",
          turnId,
          streaming: false,
          createdAt: "2026-04-01T00:00:05.000Z",
          updatedAt: "2026-04-01T00:00:05.000Z",
        },
      ],
      activities: [
        makeActivity({
          id: EventId.make("act-tools-mobile"),
          kind: SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
          summary: "2 new Solla tools: present_ship_it, thread_artifact",
          turnId,
          createdAt: "2026-04-01T00:00:00.000Z",
          payload: {
            toolNames: ["present_ship_it", "thread_artifact"],
            prompt,
          },
        }),
        makeActivity({
          id: EventId.make("act-read-mobile"),
          kind: "tool.completed",
          tone: "tool",
          summary: "Read file",
          turnId,
          createdAt: "2026-04-01T00:00:01.000Z",
          payload: { itemType: "command_execution", detail: "cat README.md" },
        }),
      ],
    });

    const feed = buildThreadFeed(thread);
    const presented = deriveThreadFeedPresentation(
      feed,
      {
        turnId,
        state: "completed",
        startedAt: "2026-04-01T00:00:00.000Z",
        completedAt: "2026-04-01T00:00:05.000Z",
      },
      new Set(),
    );

    expect(presented.map((entry) => entry.type)).toEqual([
      "message",
      "solla-tool-update",
      "turn-fold",
      "message",
    ]);
    expect(presented[1]).toEqual({
      type: "solla-tool-update",
      id: "act-tools-mobile",
      createdAt: "2026-04-01T00:00:00.000Z",
      label: "2 new Solla tools: present_ship_it, thread_artifact",
      toolNames: ["present_ship_it", "thread_artifact"],
      prompt,
    });
  });

  it("drops malformed empty solla.tools.updated activities instead of leaking them into activity groups", () => {
    const thread = makeThread({
      id: ThreadId.make("mobile-tools-empty"),
      projectId: ProjectId.make("project"),
      title: "Malformed tool updates",
      activities: [
        makeActivity({
          id: EventId.make("act-tools-mobile-empty"),
          kind: SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
          summary: "",
          turnId: TurnId.make("turn-tools-mobile-empty"),
          createdAt: "2026-04-01T00:00:00.000Z",
          payload: { prompt: "<solla_tool_update> </solla_tool_update>" },
        }),
      ],
    });
    expect(buildThreadFeed(thread)).toEqual([]);
  });

  it("derives responseApproval metadata on pending user inputs and clears on resolution", () => {
    const requestId = "response-approval:assistant:msg-9";
    const prompt = {
      messageId: "assistant:msg-9",
      question: "Which option do you want?",
      context: "Option 1 or Option 2.\n\nWhich option do you want?",
    };
    const requested = makeActivity({
      id: EventId.make("act-resp-req"),
      kind: "user-input.requested",
      tone: "approval",
      summary: "Waiting for approval",
      turnId: null,
      createdAt: "2026-04-01T00:00:00.000Z",
      payload: {
        requestId,
        responseApproval: prompt,
        questions: [
          {
            id: "t3_response_approval",
            header: "Waiting for approval",
            question: prompt.context,
            options: [
              { label: "Approve", description: "Approve" },
              { label: "Dismiss", description: "Dismiss" },
            ],
          },
        ],
      },
    });
    const open = derivePendingUserInputs([requested]);
    expect(open).toHaveLength(1);
    expect(open[0]?.responseApproval).toEqual(prompt);

    const resolved = makeActivity({
      id: EventId.make("act-resp-res"),
      kind: "user-input.resolved",
      summary: "Approval answered",
      turnId: null,
      createdAt: "2026-04-01T00:01:00.000Z",
      payload: { requestId, answers: { t3_response_approval: "Approve" } },
    });
    expect(derivePendingUserInputs([requested, resolved])).toEqual([]);
  });
});
