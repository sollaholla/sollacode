import {
  EventId,
  MessageId,
  ThreadId,
  TurnId,
  type OrchestrationThreadActivity,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveActiveWorkStartedAt,
  derivePendingApprovals,
  derivePendingUserInputs,
  deriveTaskListState,
  deriveTimelineEntries,
  deriveWorkLogEntries,
  findPanelProposedPlan,
  findWaitingProposedPlan,
  formatDuration,
  isLatestTurnSettled,
  workEntryIndicatesToolFailure,
  workEntryIndicatesToolNeutralStatus,
  workEntryIndicatesToolSuccess,
} from "./session-logic";

let nextActivityId = 0;

describe("formatDuration", () => {
  it.each([
    [125, "125ms"],
    [1_250, "1.3s"],
    [9_950, "10s"],
    [90_000, "1m 30s"],
    [3_599_600, "1h"],
    [3_600_000, "1h"],
    [569 * 60_000 + 34_000, "9h 29m"],
    [86_400_000, "1d"],
    [183_600_000, "2d 3h"],
    [Number.NaN, "0ms"],
    [-1, "0ms"],
  ])("formats %s milliseconds as %s", (durationMs, expected) => {
    expect(formatDuration(durationMs)).toBe(expected);
  });
});

function makeActivity(overrides: {
  id?: string;
  createdAt?: string;
  kind?: string;
  summary?: string;
  tone?: OrchestrationThreadActivity["tone"];
  payload?: Record<string, unknown>;
  turnId?: string;
  sequence?: number;
}): OrchestrationThreadActivity {
  const payload = overrides.payload ?? {};
  return {
    id: EventId.make(overrides.id ?? `activity-${nextActivityId++}`),
    createdAt: overrides.createdAt ?? "2026-02-23T00:00:00.000Z",
    kind: overrides.kind ?? "tool.started",
    summary: overrides.summary ?? "Tool call",
    tone: overrides.tone ?? "tool",
    payload,
    turnId: overrides.turnId ? TurnId.make(overrides.turnId) : null,
    ...(overrides.sequence !== undefined ? { sequence: overrides.sequence } : {}),
  };
}

describe("derivePendingApprovals", () => {
  it("tracks open approvals and removes resolved ones", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "approval-open",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "approval.requested",
        summary: "Command approval requested",
        tone: "approval",
        payload: {
          requestId: "req-1",
          requestKind: "command",
          detail: "bun run lint",
        },
      }),
      makeActivity({
        id: "approval-close",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "approval.resolved",
        summary: "Approval resolved",
        tone: "info",
        payload: { requestId: "req-2" },
      }),
      makeActivity({
        id: "approval-closed-request",
        createdAt: "2026-02-23T00:00:01.500Z",
        kind: "approval.requested",
        summary: "File-change approval requested",
        tone: "approval",
        payload: { requestId: "req-2", requestKind: "file-change" },
      }),
    ];

    expect(derivePendingApprovals(activities)).toEqual([
      {
        requestId: "req-1",
        requestKind: "command",
        createdAt: "2026-02-23T00:00:01.000Z",
        detail: "bun run lint",
      },
    ]);
  });

  it("maps canonical requestType payloads into pending approvals", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "approval-open-request-type",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "approval.requested",
        summary: "Command approval requested",
        tone: "approval",
        payload: {
          requestId: "req-request-type",
          requestType: "command_execution_approval",
          detail: "pwd",
        },
      }),
    ];

    expect(derivePendingApprovals(activities)).toEqual([
      {
        requestId: "req-request-type",
        requestKind: "command",
        createdAt: "2026-02-23T00:00:01.000Z",
        detail: "pwd",
      },
    ]);
  });

  it("derives dynamic tool requests as actionable generic approvals", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "approval-open-dynamic-tool",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "approval.requested",
        summary: "Approval requested",
        tone: "approval",
        payload: {
          requestId: "req-dynamic-tool",
          requestType: "dynamic_tool_call",
          detail: "Search the web",
        },
      }),
    ];

    expect(derivePendingApprovals(activities)).toEqual([
      {
        requestId: "req-dynamic-tool",
        requestKind: "command",
        createdAt: "2026-02-23T00:00:01.000Z",
        detail: "Search the web",
      },
    ]);
  });

  it("clears stale pending approvals when provider reports unknown pending request", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "approval-open-stale",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "approval.requested",
        summary: "Command approval requested",
        tone: "approval",
        payload: {
          requestId: "req-stale-1",
          requestKind: "command",
        },
      }),
      makeActivity({
        id: "approval-failed-stale",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "provider.approval.respond.failed",
        summary: "Provider approval response failed",
        tone: "error",
        payload: {
          requestId: "req-stale-1",
          detail: "Unknown pending permission request: req-stale-1",
        },
      }),
    ];

    expect(derivePendingApprovals(activities)).toEqual([]);
  });

  it("clears a Codex approval whose session no longer knows it", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "codex-approval-open",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "approval.requested",
        summary: "Command approval requested",
        tone: "approval",
        payload: { requestId: "req-codex-1", requestKind: "command" },
      }),
      makeActivity({
        id: "codex-approval-failed",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "provider.approval.respond.failed",
        summary: "Provider approval response failed",
        tone: "error",
        payload: {
          requestId: "req-codex-1",
          detail:
            "ProviderAdapterRequestError: Provider adapter request failed (codex) for item/requestApproval/decision: Unknown pending Codex approval request: req-codex-1",
        },
      }),
    ];

    expect(derivePendingApprovals(activities)).toEqual([]);
  });

  it("clears stale pending approvals when the backend marks them stale after restart", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "approval-open-stale-restart",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "approval.requested",
        summary: "Command approval requested",
        tone: "approval",
        payload: {
          requestId: "req-stale-restart-1",
          requestKind: "command",
        },
      }),
      makeActivity({
        id: "approval-failed-stale-restart",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "provider.approval.respond.failed",
        summary: "Provider approval response failed",
        tone: "error",
        payload: {
          requestId: "req-stale-restart-1",
          detail:
            "Stale pending approval request: req-stale-restart-1. Provider callback state does not survive app restarts or recovered sessions. Restart the turn to continue.",
        },
      }),
    ];

    expect(derivePendingApprovals(activities)).toEqual([]);
  });
});

describe("derivePendingUserInputs", () => {
  it("carries an agent's sign-in request to the card", () => {
    const credentialRequest = {
      origin: "https://app.example.com",
      mode: "password",
      reason: "Acme billing needs a login",
    };
    const pending = derivePendingUserInputs([
      makeActivity({
        id: "credential-request-open",
        createdAt: "2026-11-03T00:00:01.000Z",
        kind: "user-input.requested",
        summary: "Sign-in requested",
        tone: "approval",
        payload: {
          requestId: "credential-request:1",
          questions: [
            {
              id: "t3_credential_request",
              header: "Sign-in needed",
              question: "The agent needs a login.",
              options: [{ label: "Not now", description: "Carry on without." }],
              multiSelect: false,
            },
          ],
          credentialRequest,
        },
      }),
    ]);
    expect(pending[0]?.credentialRequest).toEqual(credentialRequest);
  });

  it("tracks open structured prompts and removes resolved ones", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "user-input-open",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "user-input.requested",
        summary: "User input requested",
        tone: "info",
        payload: {
          requestId: "req-user-input-1",
          questions: [
            {
              id: "sandbox_mode",
              header: "Sandbox",
              question: "Which mode should be used?",
              options: [
                {
                  label: "workspace-write",
                  description: "Allow workspace writes only",
                },
              ],
              multiSelect: true,
            },
          ],
        },
      }),
      makeActivity({
        id: "user-input-resolved",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "user-input.resolved",
        summary: "User input submitted",
        tone: "info",
        payload: {
          requestId: "req-user-input-2",
          answers: {
            sandbox_mode: "workspace-write",
          },
        },
      }),
      makeActivity({
        id: "user-input-open-2",
        createdAt: "2026-02-23T00:00:01.500Z",
        kind: "user-input.requested",
        summary: "User input requested",
        tone: "info",
        payload: {
          requestId: "req-user-input-2",
          questions: [
            {
              id: "approval",
              header: "Approval",
              question: "Continue?",
              options: [
                {
                  label: "yes",
                  description: "Continue execution",
                },
              ],
              multiSelect: false,
            },
          ],
        },
      }),
    ];

    expect(derivePendingUserInputs(activities)).toEqual([
      {
        turnId: null,
        requestId: "req-user-input-1",
        createdAt: "2026-02-23T00:00:01.000Z",
        questions: [
          {
            id: "sandbox_mode",
            header: "Sandbox",
            question: "Which mode should be used?",
            options: [
              {
                label: "workspace-write",
                description: "Allow workspace writes only",
              },
            ],
            multiSelect: true,
          },
        ],
      },
    ]);
  });

  it("clears stale pending user-input prompts when the provider reports an orphaned request", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "user-input-open-stale",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "user-input.requested",
        summary: "User input requested",
        tone: "info",
        payload: {
          requestId: "req-user-input-stale-1",
          questions: [
            {
              id: "sandbox_mode",
              header: "Sandbox",
              question: "Which mode should be used?",
              options: [
                {
                  label: "workspace-write",
                  description: "Allow workspace writes only",
                },
              ],
              multiSelect: false,
            },
          ],
        },
      }),
      makeActivity({
        id: "user-input-failed-stale",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "provider.user-input.respond.failed",
        summary: "Provider user input response failed",
        tone: "error",
        payload: {
          requestId: "req-user-input-stale-1",
          detail:
            "Provider adapter request failed (codex) for item/tool/requestUserInput: Unknown pending Codex user input request: req-user-input-stale-1",
        },
      }),
    ];

    expect(derivePendingUserInputs(activities)).toEqual([]);
  });

  it("puts the current turn's question ahead of one left by an earlier turn", () => {
    const question = (id: string, turnId: string, createdAt: string) =>
      makeActivity({
        id,
        kind: "user-input.requested",
        turnId,
        createdAt,
        payload: {
          requestId: id,
          questions: [
            {
              id: "q",
              header: "Q",
              question: "Which?",
              options: [{ label: "A", description: "a" }],
            },
          ],
        },
      });
    const activities = [
      question("req-old", "turn-1", "2026-01-01T00:00:00.000Z"),
      question("req-live", "turn-2", "2026-01-01T00:05:00.000Z"),
    ];
    expect(derivePendingUserInputs(activities).map((p) => p.requestId)).toEqual([
      "req-old",
      "req-live",
    ]);
    expect(
      derivePendingUserInputs(activities, TurnId.make("turn-2")).map((p) => p.requestId),
    ).toEqual(["req-live", "req-old"]);
  });

  it("keeps a question answerable after the turn that asked it has ended", () => {
    // A restart, interrupt or follow-up ends the asking turn and its provider
    // callback, but the server delivers the answer as the next message, so the
    // question must stay on screen: the sidebar still shows the thread asking.
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "user-input-open",
        kind: "user-input.requested",
        turnId: "turn-1",
        payload: {
          requestId: "req-user-input-1",
          questions: [
            {
              id: "mode",
              header: "Mode",
              question: "Which mode should be used?",
              options: [
                { label: "Fast", description: "Skim it" },
                { label: "Thorough", description: "Read everything" },
              ],
            },
          ],
        },
      }),
      makeActivity({
        id: "later-turn-work",
        kind: "tool.completed",
        turnId: "turn-2",
        payload: {},
      }),
    ];

    expect(derivePendingUserInputs(activities).map((pending) => pending.requestId)).toEqual([
      "req-user-input-1",
    ]);
  });

  it("parses responseApproval metadata on pending user-input cards and clears it when resolved", () => {
    const requestId = "response-approval:assistant:msg-42";
    const prompt = {
      messageId: "assistant:msg-42",
      question: "Should I proceed?",
      context: "The staging deploy is ready.\n\nShould I proceed?",
    };
    const requested = makeActivity({
      id: "response-approval-req",
      kind: "user-input.requested",
      tone: "approval",
      summary: "Waiting for approval",
      payload: {
        requestId,
        responseApproval: prompt,
        questions: [
          {
            id: "t3_response_approval",
            header: "Waiting for approval",
            question: prompt.context,
            options: [
              { label: "Approve", description: "Approve and proceed." },
              { label: "Dismiss", description: "Dismiss card." },
            ],
          },
        ],
      },
    });

    const open = derivePendingUserInputs([requested]);
    expect(open).toHaveLength(1);
    expect(open[0]?.responseApproval).toEqual(prompt);

    const resolved = makeActivity({
      id: "response-approval-res",
      kind: "user-input.resolved",
      createdAt: "2026-02-23T00:01:00.000Z",
      payload: { requestId, answers: { t3_response_approval: "Dismiss" } },
    });
    expect(derivePendingUserInputs([requested, resolved])).toEqual([]);
  });
});
describe("deriveTaskListState", () => {
  const taskList = (
    id: string,
    createdAt: string,
    turnId: string | null,
    steps: ReadonlyArray<{ step: string; status: string }>,
    explanation?: string,
  ) =>
    makeActivity({
      id,
      createdAt,
      kind: "turn.plan.updated",
      summary: "Tasks updated",
      tone: "info",
      ...(turnId === null ? {} : { turnId }),
      payload: { ...(explanation ? { explanation } : {}), plan: steps },
    });

  it("returns the newest task list", () => {
    const activities: OrchestrationThreadActivity[] = [
      taskList("tasks-old", "2026-02-23T00:00:01.000Z", "turn-1", [
        { step: "Inspect code", status: "pending" },
      ]),
      taskList(
        "tasks-latest",
        "2026-02-23T00:00:02.000Z",
        "turn-1",
        [{ step: "Implement Codex user input", status: "inProgress" }],
        "Refined plan",
      ),
    ];

    expect(deriveTaskListState(activities)).toEqual({
      createdAt: "2026-02-23T00:00:02.000Z",
      turnId: "turn-1",
      explanation: "Refined plan",
      steps: [{ step: "Implement Codex user input", status: "inProgress" }],
    });
  });

  it("keeps an earlier turn's list across a follow-up question", () => {
    const activities = [
      taskList("tasks-turn-1", "2026-02-23T00:00:01.000Z", "turn-1", [
        { step: "Write tests", status: "completed" },
      ]),
    ];
    expect(deriveTaskListState(activities)?.steps).toEqual([
      { step: "Write tests", status: "completed" },
    ]);
  });

  it("lets a refresh, which has no turn, replace the list it corrected", () => {
    const activities = [
      taskList("tasks-turn-1", "2026-02-23T00:00:01.000Z", "turn-1", [
        { step: "Write tests", status: "inProgress" },
      ]),
      taskList("tasks-refresh", "2026-02-23T00:00:05.000Z", null, [
        { step: "Write tests", status: "completed" },
      ]),
    ];
    expect(deriveTaskListState(activities)?.steps).toEqual([
      { step: "Write tests", status: "completed" },
    ]);
  });

  it("hides tasks from before the newest plan: they are not its steps", () => {
    const activities = [
      taskList("tasks-old-work", "2026-02-23T00:00:01.000Z", "turn-1", [
        { step: "Ship the old feature", status: "completed" },
      ]),
    ];
    const plans = [{ id: "plan-new", createdAt: "2026-02-23T00:00:03.000Z" }];
    expect(deriveTaskListState(activities, plans)).toBeNull();
    expect(
      deriveTaskListState(
        [
          ...activities,
          taskList("tasks-for-plan", "2026-02-23T00:00:04.000Z", "turn-2", [
            { step: "First plan step", status: "inProgress" },
          ]),
        ],
        plans,
      )?.steps,
    ).toEqual([{ step: "First plan step", status: "inProgress" }]);
  });
});

const makePlan = (
  id: string,
  createdAt: string,
  overrides: Partial<{
    implementedAt: string | null;
    implementationThreadId: ThreadId | null;
    closedAt: string | null;
    turnId: TurnId | null;
  }> = {},
) => ({
  id,
  turnId: TurnId.make(`turn-${id}`),
  planMarkdown: `# ${id}`,
  implementedAt: null,
  implementationThreadId: null,
  closedAt: null,
  createdAt,
  updatedAt: createdAt,
  ...overrides,
});

describe("findWaitingProposedPlan", () => {
  it("waits on the newest plan while it is open", () => {
    const plans = [
      makePlan("plan-a", "2026-02-23T00:00:01.000Z"),
      makePlan("plan-b", "2026-02-23T00:00:02.000Z"),
    ];
    expect(findWaitingProposedPlan(plans)?.id).toBe("plan-b");
  });

  it("never falls back to an older plan once the newest is implemented or closed", () => {
    // The 2026-10-10 report: a built ARCore plan came back as "Plan Ready"
    // because the newest-plan check fell through to older plans.
    const older = makePlan("plan-arcore", "2026-02-23T00:00:01.000Z");
    expect(
      findWaitingProposedPlan([
        older,
        makePlan("plan-security", "2026-02-23T00:00:02.000Z", {
          closedAt: "2026-02-23T00:00:03.000Z",
        }),
      ]),
    ).toBeNull();
    expect(
      findWaitingProposedPlan([
        older,
        makePlan("plan-security", "2026-02-23T00:00:02.000Z", {
          implementedAt: "2026-02-23T00:00:03.000Z",
          implementationThreadId: ThreadId.make("thread-1"),
        }),
      ]),
    ).toBeNull();
  });

  it("ignores a newer update time on an older plan", () => {
    // Implementing a plan bumps its updatedAt; age is when it was proposed.
    const plans = [
      {
        ...makePlan("plan-old", "2026-02-23T00:00:01.000Z", {
          implementedAt: "2026-02-23T00:00:09.000Z",
        }),
        updatedAt: "2026-02-23T00:00:09.000Z",
      },
      makePlan("plan-new", "2026-02-23T00:00:02.000Z"),
    ];
    expect(findWaitingProposedPlan(plans)?.id).toBe("plan-new");
  });
});

describe("findPanelProposedPlan", () => {
  const threadId = ThreadId.make("thread-1");
  const sourceThreadId = ThreadId.make("thread-source");

  it("shows the waiting plan first", () => {
    expect(
      findPanelProposedPlan({
        threads: [
          {
            id: threadId,
            proposedPlans: [
              makePlan("plan-a", "2026-02-23T00:00:01.000Z"),
              makePlan("plan-b", "2026-02-23T00:00:02.000Z"),
            ],
          },
        ],
        threadId,
        sourceProposedPlan: undefined,
      }),
    ).toMatchObject({ plan: { id: "plan-b" }, status: "waiting" });
  });

  it("keeps the plan an implementation thread is carrying out", () => {
    expect(
      findPanelProposedPlan({
        threads: [
          { id: threadId, proposedPlans: [] },
          {
            id: sourceThreadId,
            proposedPlans: [
              makePlan("plan-source", "2026-02-23T00:00:01.000Z", {
                implementedAt: "2026-02-23T00:00:02.000Z",
                implementationThreadId: threadId,
              }),
            ],
          },
        ],
        threadId,
        sourceProposedPlan: { threadId: sourceThreadId, planId: "plan-source" },
      }),
    ).toMatchObject({ plan: { id: "plan-source" }, status: "implemented" });
  });

  it("labels older plans as history instead of offering them for approval", () => {
    const plans = [
      makePlan("plan-a", "2026-02-23T00:00:01.000Z"),
      makePlan("plan-b", "2026-02-23T00:00:02.000Z", { closedAt: "2026-02-23T00:00:03.000Z" }),
    ];
    expect(
      findPanelProposedPlan({
        threads: [{ id: threadId, proposedPlans: plans }],
        threadId,
        sourceProposedPlan: undefined,
      }),
    ).toMatchObject({ plan: { id: "plan-b" }, status: "closed" });
  });
});

describe("workEntryIndicatesToolFailure", () => {
  const base = {
    id: "w1",
    createdAt: "2026-01-01T00:00:00.000Z",
    label: "Read",
  };

  it("is true for error tone", () => {
    expect(
      workEntryIndicatesToolFailure({
        ...base,
        tone: "error",
        detail: "nothing special",
      }),
    ).toBe(true);
  });

  it("is true when lifecycle says failed even if detail is empty", () => {
    expect(
      workEntryIndicatesToolFailure({
        ...base,
        tone: "tool",
        toolLifecycleStatus: "failed",
      }),
    ).toBe(true);
  });

  it("detects file-not-found style tool output with completed lifecycle", () => {
    expect(
      workEntryIndicatesToolFailure({
        ...base,
        tone: "tool",
        toolLifecycleStatus: "completed",
        detail: "File not found: C:\\foo\\nonexistent.ts",
      }),
    ).toBe(true);
  });

  it("detects glob no files and PowerShell command errors", () => {
    expect(
      workEntryIndicatesToolFailure({
        ...base,
        label: "Glob",
        tone: "tool",
        detail: "No files found",
      }),
    ).toBe(true);
    expect(
      workEntryIndicatesToolFailure({
        ...base,
        label: "Bash",
        tone: "tool",
        detail:
          "The term 'this_is_not_a_command' is not recognized as the name of a cmdlet, function, script file, or operable program.",
      }),
    ).toBe(true);
  });

  it("is false for successful completed tools", () => {
    expect(
      workEntryIndicatesToolFailure({
        ...base,
        tone: "tool",
        toolLifecycleStatus: "completed",
        detail: "Found 3 matching files",
      }),
    ).toBe(false);
  });

  it("treats successful tool rows as success candidates", () => {
    expect(
      workEntryIndicatesToolSuccess({
        ...base,
        tone: "tool",
        toolLifecycleStatus: "completed",
        detail: "ok",
      }),
    ).toBe(true);
    expect(
      workEntryIndicatesToolSuccess({
        ...base,
        tone: "tool",
        toolLifecycleStatus: "inProgress",
        detail: "…",
      }),
    ).toBe(false);
    expect(workEntryIndicatesToolSuccess({ ...base, tone: "thinking", detail: "…" })).toBe(false);
    // Thoughts are neither successes nor incomplete tools: a neutral verdict
    // would filter them out of every grouped work log.
    expect(workEntryIndicatesToolNeutralStatus({ ...base, tone: "thinking", detail: "…" })).toBe(
      false,
    );
    expect(
      workEntryIndicatesToolNeutralStatus({
        ...base,
        tone: "tool",
        toolLifecycleStatus: "inProgress",
        detail: "…",
      }),
    ).toBe(true);
    expect(
      workEntryIndicatesToolNeutralStatus({
        ...base,
        tone: "tool",
        toolLifecycleStatus: "completed",
        detail: "ok",
      }),
    ).toBe(false);
  });

  it("does not run heuristics on non-tool info rows", () => {
    expect(
      workEntryIndicatesToolFailure({
        ...base,
        label: "Context compacted",
        tone: "info",
        detail: "File not found in conversation",
      }),
    ).toBe(false);
  });
});

describe("deriveWorkLogEntries", () => {
  it("keeps queued-message hand-offs out of the log; the queue panel shows them", () => {
    expect(
      deriveWorkLogEntries([
        makeActivity({
          id: "steered",
          kind: "provider.queue.steered",
          summary: "Queued message handed to the running turn",
          payload: { messageIds: ["held-user-message:a"] },
        }),
        makeActivity({
          id: "returned",
          kind: "provider.queue.steer-returned",
          summary: "Queued message waiting again",
          payload: { messageIds: ["held-user-message:a"] },
        }),
      ]),
    ).toEqual([]);
  });

  it("shows Agent mode's actual answer once, in place of the generic resolution", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "resolved",
        kind: "user-input.resolved",
        summary: "User input submitted",
        payload: { requestId: "input-1" },
      }),
      makeActivity({
        id: "auto-answer",
        kind: "user-input.auto-answered",
        summary: "Answered by Agent mode",
        payload: { requestId: "input-1", detail: "Keep existing settings" },
      }),
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      label: "Answered automatically",
      detail: "Keep existing settings",
    });
  });

  it("reads saved OpenCode commands and failed exit codes from nested state", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "opencode-bash",
        kind: "tool.completed",
        summary: "bash",
        payload: {
          itemType: "command_execution",
          title: "bash",
          detail: "test failure output",
          data: {
            tool: "bash",
            state: {
              status: "completed",
              input: { command: "run-tests" },
              metadata: { exit: 1 },
              output: "test failure output",
            },
          },
        },
      }),
    ]);
    expect(entry).toMatchObject({
      command: "run-tests",
      detail: "test failure output",
      toolLifecycleStatus: "failed",
    });
    expect(workEntryIndicatesToolFailure(entry!)).toBe(true);
  });

  it("leaves provider failures to the pause card, old rows included", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "failed-turn",
        kind: "runtime.error",
        tone: "error",
        summary: "Runtime error",
        payload: { message: "permission denied" },
      }),
      makeActivity({
        id: "failed-start",
        kind: "provider.turn.start.failed",
        tone: "error",
        summary: "Provider turn start failed",
      }),
      makeActivity({
        id: "old-switch",
        kind: "provider.failover.completed",
        summary: "usage exhausted · switched to Codex",
      }),
      makeActivity({ id: "old-hold", kind: "usage-guard.paused", summary: "Cooling down" }),
    ]);
    expect(entries).toEqual([]);
  });

  it("leaves answered approvals out of the log — the tool's own row shows how it ended", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "auto-approved",
        kind: "approval.resolved",
        tone: "approval",
        summary: "Approval resolved",
        payload: { requestId: "request-1", requestType: "mcp_tool_call", decision: "accept" },
      }),
    ]);
    expect(entries).toEqual([]);
  });

  it("keeps the provider retry marker out of the log — the Working row already says it", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "provider-upstream-retry:thread-1:turn-1",
        kind: "provider.overload.retrying",
        summary: "Provider slow — retrying shortly",
        payload: { reason: "provider_overloaded:retrying;attempt=2;delay_ms=1000" },
      }),
      makeActivity({
        id: "tool-done",
        kind: "tool.completed",
        summary: "grep",
      }),
    ]);
    expect(entries.map((entry) => entry.id)).toEqual(["tool-done"]);
  });

  it("renders Grok thought-chunk activities as thinking, not as a finished tool", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "reasoning:thread-1:turn-1",
        kind: "reasoning.updated",
        summary: "Thinking",
        tone: "info",
        payload: { itemType: "reasoning", title: "Thinking", detail: "Checking the scene" },
      }),
    ]);
    expect(entry?.tone).toBe("thinking");
    expect(entry?.label).toBe("Thinking");
    expect(workEntryIndicatesToolSuccess(entry!)).toBe(false);
  });

  it("shows a picture Antigravity read in its row, from a raw or an already-read payload", () => {
    const path = "/Users/me/site/out/crops.png";
    const raw = { data: { name: "read_file", arguments: { Path: path } } };
    const stored = {
      itemType: "dynamic_tool_call",
      title: "Read file",
      data: { name: "read_file", arguments: { Path: path }, kind: "read", path },
    };
    for (const [id, payload] of [
      ["raw", raw],
      ["stored", stored],
    ] as const) {
      const [entry] = deriveWorkLogEntries([
        makeActivity({ id, kind: "tool.completed", summary: "read_file", tone: "tool", payload }),
      ]);
      expect(entry).toMatchObject({ readImagePath: path, itemType: "image_view" });
    }
  });

  it("hides generic Generating reasoning status while keeping useful reasoning/status rows", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "generating",
        kind: "reasoning.updated",
        summary: "Generating",
        tone: "info",
        payload: { itemType: "reasoning", title: "Generating", detail: "Generating" },
      }),
      makeActivity({
        id: "working-status",
        kind: "reasoning.updated",
        summary: "Working",
        tone: "info",
        payload: {
          itemType: "reasoning",
          title: "Working",
          detail: "Follow-up queued until the current response finishes",
        },
      }),
    ]);

    expect(entries.map((entry) => entry.label)).toEqual(["Working"]);
    expect(entries[0]?.detail).toBe("Follow-up queued until the current response finishes");
  });

  it("keeps Token Optimizer summaries out of the visible work log", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "optimizer",
        kind: "token-optimizer.applied",
        summary: "Optimized 2 pages · saved ~1,200 tokens",
        tone: "info",
        payload: {
          kind: "token-optimizer.applied",
          model: "claude-fable-5",
          compressedChars: 42_000,
          pageCount: 2,
          estimatedTextTokens: 10_500,
          estimatedImageTokens: 6_000,
          estimatedNativeTokens: 300,
          estimatedTokensSaved: 4_200,
          attachments: [
            { id: "thread-1-page-1", name: "token-optimizer-page-1.png" },
            { id: "thread-1-page-2", name: "token-optimizer-page-2.png" },
          ],
        },
      }),
    ]);

    expect(entries).toEqual([]);
  });

  it("hides provider usage refreshes and turn usage while keeping other activity rows", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "turn-usage",
        kind: "turn.usage",
        summary: "Turn usage",
        payload: { provider: "claudeAgent", inputTokens: 10, outputTokens: 5 },
      }),
      makeActivity({
        id: "muse-polling",
        kind: "runtime.warning",
        summary:
          "Muse live streaming is unavailable for this saved session. Activity will refresh every five seconds.",
      }),
      makeActivity({
        id: "provider-usage",
        kind: "provider.usage.updated",
        summary: "Provider usage updated",
        payload: {
          provider: "codex",
          rateLimits: { primary: { usedPercent: 45 } },
        },
      }),
      makeActivity({
        id: "runtime-warning",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "runtime.warning",
        summary: "Provider request is retrying",
        tone: "info",
      }),
    ]);

    expect(entries.map((entry) => entry.label)).toEqual(["Provider request is retrying"]);
  });

  it("omits tool started entries and keeps completed entries", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "tool-complete",
        createdAt: "2026-02-23T00:00:03.000Z",
        summary: "Tool call complete",
        kind: "tool.completed",
      }),
      makeActivity({
        id: "tool-start",
        createdAt: "2026-02-23T00:00:02.000Z",
        summary: "Tool call",
        kind: "tool.started",
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries.map((entry) => entry.id)).toEqual(["tool-complete"]);
  });

  it("attaches live fileChangeDiff and preserves it when tool.updated merges into tool.completed", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "edit-updated",
        sequence: 1,
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.updated",
        summary: "Edit file",
        payload: {
          itemType: "file_change",
          status: "inProgress",
          title: "Edit file",
          data: {
            toolCallId: "call_edit_1",
            name: "edit_file",
            arguments: {
              Path: "src/App.tsx",
              Target: "const count = 1;\n",
              Replacement: "const count = 2;\n",
            },
          },
        },
      }),
      makeActivity({
        id: "edit-completed",
        sequence: 2,
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        summary: "Edit file",
        payload: {
          itemType: "file_change",
          status: "completed",
          title: "Edit file",
          detail: "Made 1 replacement",
          data: {
            toolCallId: "call_edit_1",
          },
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.fileChangeDiff).toMatchObject({
      additions: 1,
      deletions: 1,
      files: [{ path: "src/App.tsx", additions: 1, deletions: 1, kind: "edit" }],
    });
    expect(entries[0]?.changedFiles).toEqual(["src/App.tsx"]);
  });

  it("omits task.started but shows task.progress and task.completed", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "task-start",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "task.started",
        summary: "default task started",
        tone: "info",
      }),
      makeActivity({
        id: "task-progress",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "task.progress",
        summary: "Updating files",
        tone: "info",
      }),
      makeActivity({
        id: "task-complete",
        createdAt: "2026-02-23T00:00:03.000Z",
        kind: "task.completed",
        summary: "Task completed",
        tone: "info",
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries.map((entry) => entry.id)).toEqual(["task-progress", "task-complete"]);
  });

  it("uses payload summary as label for task entries when available", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "task-progress-with-summary",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "task.progress",
        summary: "Reasoning update",
        tone: "info",
        payload: { summary: "Searching for API endpoints" },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries[0]?.label).toBe("Searching for API endpoints");
  });

  it("uses payload detail as label for task.completed and preserves error tone", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "task-completed-failed",
        createdAt: "2026-02-23T00:00:03.000Z",
        kind: "task.completed",
        summary: "Task failed",
        tone: "error",
        payload: { detail: "Failed to deploy changes" },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries[0]?.label).toBe("Failed to deploy changes");
    expect(entries[0]?.tone).toBe("error");
  });

  it("keeps tool entries from every turn and tags each with its turn id", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "turn-1-tool",
        turnId: "turn-1",
        summary: "Tool call complete",
        kind: "tool.completed",
      }),
      makeActivity({
        id: "turn-2-tool",
        turnId: "turn-2",
        summary: "Tool call complete",
        kind: "tool.completed",
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries.map((entry) => entry.id)).toEqual(["turn-1-tool", "turn-2-tool"]);
    expect(entries.map((entry) => entry.turnId)).toEqual([
      TurnId.make("turn-1"),
      TurnId.make("turn-2"),
    ]);
  });

  it("omits checkpoint captured info entries", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "checkpoint",
        createdAt: "2026-02-23T00:00:01.000Z",
        summary: "Checkpoint captured",
        tone: "info",
      }),
      makeActivity({
        id: "tool-complete",
        createdAt: "2026-02-23T00:00:02.000Z",
        summary: "Ran command",
        tone: "tool",
        kind: "tool.completed",
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries.map((entry) => entry.id)).toEqual(["tool-complete"]);
  });

  it("omits ExitPlanMode lifecycle entries once the plan card is shown", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "exit-plan-updated",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.updated",
        summary: "Tool call",
        payload: {
          detail: 'ExitPlanMode: {"allowedPrompts":[{"tool":"Bash","prompt":"run tests"}]}',
        },
      }),
      makeActivity({
        id: "exit-plan-completed",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        summary: "Tool call",
        payload: {
          detail: "ExitPlanMode: {}",
        },
      }),
      makeActivity({
        id: "real-work-log",
        createdAt: "2026-02-23T00:00:03.000Z",
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          detail: "Bash: bun test",
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries.map((entry) => entry.id)).toEqual(["real-work-log"]);
  });

  it("orders work log by activity sequence when present", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "second",
        createdAt: "2026-02-23T00:00:03.000Z",
        sequence: 2,
        summary: "Tool call complete",
        kind: "tool.completed",
      }),
      makeActivity({
        id: "first",
        createdAt: "2026-02-23T00:00:04.000Z",
        sequence: 1,
        summary: "Tool call complete",
        kind: "tool.completed",
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries.map((entry) => entry.id)).toEqual(["first", "second"]);
  });

  it("extracts command text for command tool activities", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "command-tool",
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          data: {
            item: {
              command: ["bun", "run", "lint"],
            },
          },
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry?.command).toBe("bun run lint");
  });

  it("extracts failed tool lifecycle status from item payloads", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "tool-failed",
        kind: "tool.updated",
        summary: "Glob",
        tone: "tool",
        payload: {
          itemType: "mcp_tool_call",
          status: "failed",
          detail: "No files found",
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry?.toolLifecycleStatus).toBe("failed");
  });

  it("defaults tool.completed entries to completed lifecycle status", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "tool-done",
        kind: "tool.completed",
        summary: "Glob",
        tone: "tool",
        payload: {
          itemType: "mcp_tool_call",
          detail: "Found 3 files",
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry?.toolLifecycleStatus).toBe("completed");
  });

  it("preserves MCP server, tool, arguments, and results for expanded display", () => {
    const item = {
      type: "mcpToolCall",
      server: "t3-code",
      tool: "preview_status",
      arguments: {},
      status: "completed",
      result: { content: [{ type: "text", text: "attached" }] },
    };
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "mcp-tool-done",
        kind: "tool.completed",
        summary: "t3-code · preview_status",
        payload: {
          itemType: "mcp_tool_call",
          title: "t3-code · preview_status",
          data: { item },
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry?.toolTitle).toBe("t3-code · preview_status");
    expect(entry?.toolData).toEqual(item);
  });

  it("keeps MCP payloads while collapsing lifecycle updates", () => {
    const item = {
      type: "mcpToolCall",
      server: "t3-code",
      tool: "preview_snapshot",
      arguments: { interactiveOnly: true },
      status: "completed",
    };
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "mcp-tool-progress",
        kind: "tool.updated",
        summary: "t3-code · preview_snapshot",
        payload: {
          itemType: "mcp_tool_call",
          toolCallId: "call-1",
          data: { item },
        },
      }),
      makeActivity({
        id: "mcp-tool-complete",
        kind: "tool.completed",
        summary: "t3-code · preview_snapshot",
        payload: {
          itemType: "mcp_tool_call",
          toolCallId: "call-1",
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry?.toolData).toEqual(item);
  });

  it("unwraps PowerShell command wrappers for displayed command text", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "command-tool-windows-wrapper",
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          data: {
            item: {
              command: "\"C:\\Program Files\\PowerShell\\7\\pwsh.exe\" -Command 'bun run lint'",
            },
          },
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry?.command).toBe("bun run lint");
    expect(entry?.rawCommand).toBe(
      "\"C:\\Program Files\\PowerShell\\7\\pwsh.exe\" -Command 'bun run lint'",
    );
  });

  it("unwraps PowerShell command wrappers from argv-style command payloads", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "command-tool-windows-wrapper-argv",
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          data: {
            item: {
              command: ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "-Command", "rg -n foo ."],
            },
          },
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry?.command).toBe("rg -n foo .");
    expect(entry?.rawCommand).toBe(
      '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "rg -n foo ."',
    );
  });

  it("extracts command text from command detail when structured command metadata is missing", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "command-tool-windows-detail-fallback",
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          detail:
            '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoLogo -NoProfile -Command \'rg -n -F "new Date()" .\' <exited with exit code 0>',
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry?.command).toBe('rg -n -F "new Date()" .');
    expect(entry?.rawCommand).toBe(
      `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoLogo -NoProfile -Command 'rg -n -F "new Date()" .'`,
    );
  });

  it("does not unwrap shell commands when no wrapper flag is present", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "command-tool-shell-script",
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          data: {
            item: {
              command: "bash script.sh",
            },
          },
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry?.command).toBe("bash script.sh");
    expect(entry?.rawCommand).toBeUndefined();
  });

  it("keeps compact Codex tool metadata used for icons and labels", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "tool-with-metadata",
        kind: "tool.completed",
        summary: "bash",
        payload: {
          itemType: "command_execution",
          title: "bash",
          status: "completed",
          detail: '{ "dev": "vite dev --port 3000" } <exited with exit code 0>',
          data: {
            item: {
              command: ["bun", "run", "dev"],
              result: {
                content: '{ "dev": "vite dev --port 3000" } <exited with exit code 0>',
                exitCode: 0,
              },
            },
          },
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry).toMatchObject({
      command: "bun run dev",
      detail: '{ "dev": "vite dev --port 3000" }',
      itemType: "command_execution",
      toolTitle: "bash",
    });
  });

  it("extracts changed file paths for file-change tool activities", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "file-tool",
        kind: "tool.completed",
        summary: "File change",
        payload: {
          itemType: "file_change",
          data: {
            item: {
              changes: [
                { path: "apps/web/src/components/ChatView.tsx" },
                { filename: "apps/web/src/session-logic.ts" },
              ],
            },
          },
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry?.changedFiles).toEqual([
      "apps/web/src/components/ChatView.tsx",
      "apps/web/src/session-logic.ts",
    ]);
  });

  it("drops duplicated tool detail when it only repeats the title", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "read-file-generic",
        kind: "tool.completed",
        summary: "Read File",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Read File",
          detail: "Read File",
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry?.toolTitle).toBe("Read File");
    expect(entry?.detail).toBeUndefined();
  });

  it("uses grep raw output summaries instead of repeating the generic tool label", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "grep-update",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.updated",
        summary: "grep",
        payload: {
          itemType: "web_search",
          title: "grep",
          detail: "grep",
          data: {
            toolCallId: "tool-grep-1",
            kind: "search",
            rawInput: {},
          },
        },
      }),
      makeActivity({
        id: "grep-complete",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        summary: "grep",
        payload: {
          itemType: "web_search",
          title: "grep",
          detail: "grep",
          data: {
            toolCallId: "tool-grep-1",
            kind: "search",
            rawOutput: {
              totalFiles: 19,
              truncated: false,
            },
          },
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "grep-complete",
      toolTitle: "grep",
      detail: "19 files",
      itemType: "web_search",
    });
  });

  it("uses completed read-file output previews and still collapses the same tool call", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "read-update",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.updated",
        summary: "Read File",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Read File",
          detail: "Read File",
          data: {
            toolCallId: "tool-read-1",
            kind: "read",
            rawInput: {},
          },
        },
      }),
      makeActivity({
        id: "read-complete",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        summary: "Read File",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Read File",
          detail: "Read File",
          data: {
            toolCallId: "tool-read-1",
            kind: "read",
            rawOutput: {
              content:
                'import * as Effect from "effect/Effect"\nimport * as Layer from "effect/Layer"\n',
            },
          },
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "read-complete",
      toolTitle: "Read File",
      detail: 'import * as Effect from "effect/Effect"',
      itemType: "dynamic_tool_call",
    });
  });

  it("previews Muse image-read receipts already persisted as generic tool output", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "muse-read-image",
        kind: "tool.completed",
        summary: "Tool",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool",
          detail:
            "Read image file `screenshots/plateau_edge_to_bay.png` as model-visible image output.\nmedia_type: image/png\nsource_bytes: 4173209",
        },
      }),
    ]);
    expect(entry).toMatchObject({
      readImagePath: "screenshots/plateau_edge_to_bay.png",
      readImageSourceActivityId: "muse-read-image",
      toolTitle: "Read image",
    });
    expect(entry?.detail).toBeUndefined();
  });

  it("preserves a structured raster path for inline read-tool previews", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "image-read-complete",
        kind: "tool.completed",
        summary: "Read File",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Read File",
          data: {
            toolCallId: "tool-read-image",
            kind: "read",
            rawInput: { file_path: "/workspace/art/reference.JPG" },
            rawOutput: { content: "binary image" },
          },
        },
      }),
    ]);

    expect(entry?.readImagePath).toBe("/workspace/art/reference.JPG");
  });

  it("previews an image Codex generated, which reports savedPath not path", () => {
    // Codex emits itemType `image_view` both for viewing an image and for its
    // own image-generation tool. Generation writes the PNG and reports
    // `savedPath`; only `path` was read, so the row rendered as a bare
    // "Image view" with nothing to look at (reported 2026-08-31).
    const [entry] = deriveWorkLogEntries([
      // The real stream is a started/completed PAIR. The started activity has
      // no savedPath yet, so if the merge takes its payload the path is lost.
      makeActivity({
        id: "codex-image-generation-start",
        kind: "tool.started",
        summary: "Image view",
        payload: { itemType: "image_view", title: "Image view", data: { item: {} } },
      }),
      makeActivity({
        id: "codex-image-generation-complete",
        kind: "tool.completed",
        summary: "Image view",
        payload: {
          itemType: "image_view",
          title: "Image view",
          data: {
            item: {
              id: "exec-generated",
              type: "imageGeneration",
              status: "completed",
              savedPath: "/Users/dev/.codex/generated_images/thread-1/exec-generated.png",
            },
          },
        },
      }),
    ]);

    expect(entry?.readImagePath).toBe(
      "/Users/dev/.codex/generated_images/thread-1/exec-generated.png",
    );
    // The server authorizes the asset by looking up THIS activity's payload, so
    // it has to be the completed one that carried savedPath. Pointing at the
    // started activity would fail authorization and render nothing.
    expect(entry?.readImageSourceActivityId).toBe("codex-image-generation-complete");
  });

  it("uses the persisted Deep Code ReadImage receipt instead of its display label", () => {
    const path = String.raw`D:\GameProject\Assets\Temp\nf_probe_100.png`;
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "deepcode-image-complete",
        kind: "tool.completed",
        summary: "Image view",
        payload: {
          itemType: "image_view",
          title: "Image view",
          detail: `ReadImage: ${path}`,
          data: {
            toolName: "ReadImage",
            params: path,
            result: `<path>${path}</path>\n<type>image</type>`,
          },
        },
      }),
    ]);
    expect(entry?.readImagePath).toBe(path);
    expect(entry?.readImageSourceActivityId).toBe("deepcode-image-complete");
  });

  it("recovers image previews from Claude Read invocation details", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "claude-image-read-complete",
        kind: "tool.completed",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: 'Read: {"file_path":"/Users/example/project/build/renders/stairdoor_in.png"}',
        },
      }),
    ]);

    expect(entry).toMatchObject({
      toolTitle: "Read image",
      readImagePath: "/Users/example/project/build/renders/stairdoor_in.png",
    });
    expect(entry?.detail).toBeUndefined();
  });

  it("keeps the image the read tool returned, which outlives the file it read", () => {
    // A whole 1x1 PNG: a stored copy only counts when it ends where a PNG ends.
    const base64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "claude-scratch-read-start",
        kind: "tool.started",
        summary: "Tool call",
        payload: { itemType: "dynamic_tool_call", title: "Tool call", detail: "Read: {}" },
      }),
      makeActivity({
        id: "claude-scratch-read-complete",
        kind: "tool.completed",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: 'Read: {"file_path":"/tmp/shots-before/jacket-right-thumb.png"}',
          data: {
            toolName: "Read",
            input: { file_path: "/tmp/shots-before/jacket-right-thumb.png" },
            result: {
              type: "tool_result",
              content: [
                {
                  type: "image",
                  source: { type: "base64", media_type: "image/png", data: base64 },
                },
              ],
            },
          },
        },
      }),
    ]);

    expect(entry?.readImagePath).toBe("/tmp/shots-before/jacket-right-thumb.png");
    expect(entry?.readImageInlineSrc).toBe(`data:image/png;base64,${base64}`);
  });

  describe("a Claude Read of a picture whose path is too long for the row's detail", () => {
    const path = `/Users/me/${"nested-folder/".repeat(14)}side.png`;
    const invocation = `Read: ${JSON.stringify({ file_path: path })}`;
    const detail = `${invocation.slice(0, 177)}...`;
    const result = {
      content: [{ type: "image", mimeType: "image/png", attachmentId: "thread-1-side" }],
    };
    // Claude reports a call three times: its input, its result, then completion.
    const deriveCall = (payload: Record<string, unknown>, data: Record<string, unknown>) =>
      deriveWorkLogEntries(
        (["tool.updated", "tool.updated", "tool.completed"] as const).map((kind, index) =>
          makeActivity({
            id: `long-read-${index}`,
            createdAt: `2026-12-26T00:00:0${index}.000Z`,
            kind,
            summary: "Tool call",
            payload: { ...payload, detail, data: index === 0 ? data : { ...data, result } },
          }),
        ),
      );

    it.each([
      {
        shape: "projected by the server",
        payload: { itemType: "image_view", title: "Read image" },
        data: { kind: "read", path, files: [{ path }] },
      },
      {
        shape: "as stored",
        payload: { itemType: "dynamic_tool_call", title: "Tool call" },
        data: { toolName: "Read", input: { file_path: path } },
      },
    ])("shows one image row, $shape", ({ payload, data }) => {
      expect(detail).not.toContain("side.png");
      const entries = deriveCall(payload, data);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        toolTitle: "Read image",
        readImagePath: path,
        readImageAttachmentId: "thread-1-side",
        readImageSourceActivityId: "long-read-2",
      });
      expect(entries[0]?.detail).toBeUndefined();
      expect(entries[0]?.changedFiles).toBeUndefined();
    });

    it.each(["Write", "Edit"])("leaves a %s of the same path a plain tool row", (toolName) => {
      const [entry] = deriveCall(
        { itemType: "dynamic_tool_call", title: "Tool call" },
        { toolName, input: { file_path: path } },
      );
      expect(entry?.toolTitle).toBe("Tool call");
      expect(entry?.readImagePath).toBeUndefined();
      expect(entry?.readImageAttachmentId).toBeUndefined();
    });
  });

  it("shows the page a browser snapshot captured on its row", () => {
    const jpeg = "/9j/2Q==";
    const snapshotRow = (id: string, image: unknown) =>
      makeActivity({
        id,
        kind: "tool.completed",
        summary: "t3-code · preview_snapshot",
        payload: {
          itemType: "mcp_tool_call",
          title: "MCP tool call",
          data: {
            toolName: "mcp__t3-code__preview_snapshot",
            input: { tabId: "tab_1" },
            result: {
              type: "tool_result",
              content: [{ type: "text", text: '{"url":"https://example.com"}' }, image],
            },
          },
        },
      });
    const [inline] = deriveWorkLogEntries([
      makeActivity({
        id: "snapshot-start",
        kind: "tool.updated",
        summary: "MCP tool call",
        payload: { itemType: "mcp_tool_call", title: "MCP tool call", status: "inProgress" },
      }),
      snapshotRow("snapshot-complete", {
        type: "image",
        source: { type: "base64", media_type: "image/jpeg", data: jpeg },
      }),
    ]);
    expect(inline?.snapshotImageSrc).toBe(`data:image/jpeg;base64,${jpeg}`);
    // A snapshot is not a file read: no path, and nothing to fetch.
    expect(inline?.readImagePath).toBeUndefined();

    // Since 0.1.708 the server keeps the picture as an attachment instead.
    const [stored] = deriveWorkLogEntries([
      snapshotRow("snapshot-stored", {
        type: "image",
        mimeType: "image/jpeg",
        attachmentId: "thread-1-abc",
      }),
    ]);
    expect(stored?.snapshotAttachmentId).toBe("thread-1-abc");
    expect(stored?.snapshotImageSrc).toBeUndefined();

    // A copy the old payload cap cut short is no picture at all.
    const [cut] = deriveWorkLogEntries([
      snapshotRow("snapshot-cut", {
        type: "image",
        source: { type: "base64", media_type: "image/jpeg", data: "/9j/4AAQSkZJRgABAQAAAQABAAD" },
      }),
    ]);
    expect(cut?.snapshotImageSrc).toBeUndefined();
  });

  it("recovers an absolute Windows image path from a malformed project-prefixed tool path", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "windows-image-read-complete",
        kind: "tool.completed",
        summary: "Read File",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Read File",
          data: {
            kind: "read",
            rawInput: {
              file_path: "OpenWorldGame/C:/Users/me/OpenWorldGame/build/renders/preview.png",
            },
          },
        },
      }),
    ]);

    expect(entry?.readImagePath).toBe("C:/Users/me/OpenWorldGame/build/renders/preview.png");
  });

  it("preserves versioned Temp image paths from Windows image-view tool calls", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "windows-temp-image-view-complete",
        kind: "tool.completed",
        summary: "Image view",
        payload: {
          itemType: "image_view",
          title: String.raw`Image view D:\GameProject\Temp\billboard_scene_after_dominant_forest.png`,
          data: {
            rawInput: {
              path: String.raw`D:\GameProject\Temp\billboard_scene_after_dominant_forest.png`,
            },
          },
        },
      }),
    ]);

    expect(entry?.readImagePath).toBe(
      String.raw`D:\GameProject\Temp\billboard_scene_after_dominant_forest.png`,
    );
  });

  it("previews saved image-view rows with a full projected path and truncated detail", () => {
    const path = "/workspace/agents/project/evidence/native-capture/eye-forward-00.png";
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "projected-image-view",
        kind: "tool.completed",
        summary: "Image view",
        payload: {
          itemType: "image_view",
          title: "Image view",
          detail: path.slice(0, 40) + "...",
          data: { files: [{ path }] },
        },
      }),
    ]);
    expect(entry).toMatchObject({
      readImagePath: path,
      readImageSourceActivityId: "projected-image-view",
      toolTitle: "Image view",
    });
    expect(entry?.detail).toBeUndefined();
    expect(entry?.changedFiles).toBeUndefined();
  });

  it("recovers a local image path when Image view only reports it in the title", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "mac-image-view-title-only",
        kind: "tool.completed",
        summary: "Image view",
        payload: {
          title: "Image view /Users/me/Desktop/OpenWorldGame/build/renders/scene.png",
          detail: "/Users/me/Desktop/OpenWorldGame/build/renders/scene.png",
        },
      }),
    ]);

    expect(entry?.readImagePath).toBe("/Users/me/Desktop/OpenWorldGame/build/renders/scene.png");
  });

  it("collapses a Windows image-view lifecycle without duplicating the raw path", () => {
    const imagePath = String.raw`D:\GameProject\Temp\BillboardNormalValidation\conifer_22_5.png`;
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "windows-image-view-update",
        kind: "tool.updated",
        summary: "Tool call",
        payload: {
          itemType: "image_view",
          title: "Tool call",
          detail: imagePath,
          data: {
            toolCallId: "tool-image-view-1",
            item: { path: imagePath, type: "imageView" },
          },
        },
      }),
      makeActivity({
        id: "windows-image-view-complete",
        kind: "tool.completed",
        summary: "Image view",
        payload: {
          itemType: "image_view",
          title: "Image view",
          detail: imagePath,
          data: {
            toolCallId: "tool-image-view-1",
            item: { path: imagePath, type: "imageView" },
          },
        },
      }),
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "windows-image-view-complete",
      readImagePath: imagePath,
      readImageSourceActivityId: "windows-image-view-complete",
    });
    expect(entries[0]?.detail).toBeUndefined();
    expect(entries[0]?.changedFiles).toBeUndefined();
  });

  it("keeps the authorizing activity id when a later lifecycle row omits the image path", () => {
    const imagePath = "/tmp/sig_b.png";
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "image-read-update-with-path",
        kind: "tool.updated",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: `Read: {"file_path":"${imagePath}"}`,
          data: { toolCallId: "tool-read-image-lifecycle" },
        },
      }),
      makeActivity({
        id: "image-read-complete-without-path",
        kind: "tool.completed",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          data: { toolCallId: "tool-read-image-lifecycle", status: "completed" },
        },
      }),
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "image-read-complete-without-path",
      readImagePath: imagePath,
      readImageSourceActivityId: "image-read-update-with-path",
    });
  });

  it("does not preview non-raster or non-read tool paths", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "svg-read-complete",
        kind: "tool.completed",
        summary: "Read File",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Read File",
          data: {
            kind: "read",
            rawInput: { path: "/workspace/art/vector.svg" },
          },
        },
      }),
      makeActivity({
        id: "png-write-complete",
        kind: "tool.completed",
        summary: "Write File",
        payload: {
          itemType: "file_change",
          title: "Write File",
          data: {
            kind: "write",
            rawInput: { path: "/workspace/art/output.png" },
          },
        },
      }),
    ]);

    expect(entries.map((entry) => entry.readImagePath)).toEqual([undefined, undefined]);
  });

  it("does not infer image previews from shell commands that merely mention raster paths", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "png-shell-command-complete",
        kind: "tool.completed",
        summary: "Command run",
        payload: {
          itemType: "command_execution",
          title: "Bash",
          detail: "rm -f export/Textures/T_Troffer_*.png",
          data: {
            kind: "execute",
            rawInput: {
              command: "rm -f export/Textures/T_Troffer_*.png",
            },
          },
        },
      }),
    ]);

    expect(entry).toMatchObject({
      itemType: "command_execution",
      toolTitle: "Bash",
    });
    expect(entry?.readImagePath).toBeUndefined();
  });

  it("does not infer image previews from untyped tool text that happens to be an image path", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "generic-tool-image-text",
        kind: "tool.completed",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: "/tmp/incidental-output.png",
        },
      }),
    ]);

    expect(entry?.readImagePath).toBeUndefined();
    expect(entry?.detail).toBe("/tmp/incidental-output.png");
  });

  it("does not use command stdout as the detail when Cursor omits the command input", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "cursor-command-complete",
        createdAt: "2026-04-16T22:40:42.221Z",
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          title: "Ran command",
          data: {
            toolCallId: "toolu_vrtx_01WypXgRM8PPygBtrVAZwzy5",
            kind: "execute",
            rawInput: {},
            rawOutput: {
              exitCode: 0,
              stdout: "total 960\napps\npackages\n",
              stderr: "",
            },
          },
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry).toMatchObject({
      id: "cursor-command-complete",
      label: "Ran command",
      itemType: "command_execution",
      toolTitle: "Ran command",
    });
    expect(entry?.detail).toBeUndefined();
    expect(entry?.command).toBeUndefined();
  });

  it("collapses legacy completed tool rows that are missing tool metadata", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "legacy-read-update",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.updated",
        summary: "Read File",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Read File",
          detail: "Read File",
          data: {
            toolCallId: "tool-read-legacy",
            kind: "read",
            rawInput: {},
          },
        },
      }),
      makeActivity({
        id: "legacy-read-complete",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        summary: "Read File",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Read File",
          detail: "Read File",
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "legacy-read-complete",
      toolTitle: "Read File",
      itemType: "dynamic_tool_call",
    });
    expect(entries[0]?.detail).toBeUndefined();
  });

  it("collapses repeated lifecycle updates for the same tool call into one entry", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "tool-update-1",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.updated",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: 'Read: {"file_path":"/tmp/app.ts"}',
        },
      }),
      makeActivity({
        id: "tool-update-2",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.updated",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: 'Read: {"file_path":"/tmp/app.ts"}',
          data: {
            item: {
              command: ["sed", "-n", "1,40p", "/tmp/app.ts"],
            },
          },
        },
      }),
      makeActivity({
        id: "tool-complete",
        createdAt: "2026-02-23T00:00:03.000Z",
        kind: "tool.completed",
        summary: "Tool call completed",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: 'Read: {"file_path":"/tmp/app.ts"}',
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "tool-complete",
      createdAt: "2026-02-23T00:00:03.000Z",
      label: "Tool call completed",
      detail: 'Read: {"file_path":"/tmp/app.ts"}',
      command: "sed -n 1,40p /tmp/app.ts",
      itemType: "dynamic_tool_call",
      toolTitle: "Tool call",
    });
  });

  it("keeps separate tool entries when an identical call starts after the prior one completed", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "tool-1-update",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.updated",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: 'Read: {"file_path":"/tmp/app.ts"}',
        },
      }),
      makeActivity({
        id: "tool-1-complete",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        summary: "Tool call completed",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: 'Read: {"file_path":"/tmp/app.ts"}',
        },
      }),
      makeActivity({
        id: "tool-2-update",
        createdAt: "2026-02-23T00:00:03.000Z",
        kind: "tool.updated",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: 'Read: {"file_path":"/tmp/app.ts"}',
        },
      }),
      makeActivity({
        id: "tool-2-complete",
        createdAt: "2026-02-23T00:00:04.000Z",
        kind: "tool.completed",
        summary: "Tool call completed",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: 'Read: {"file_path":"/tmp/app.ts"}',
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);

    expect(entries.map((entry) => entry.id)).toEqual(["tool-1-complete", "tool-2-complete"]);
  });

  it("collapses same-timestamp lifecycle rows even when completed sorts before updated by id", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "z-update-earlier",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.updated",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: 'Read: {"file_path":"/tmp/app.ts"}',
        },
      }),
      makeActivity({
        id: "a-complete-same-timestamp",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: 'Read: {"file_path":"/tmp/app.ts"}',
        },
      }),
      makeActivity({
        id: "z-update-same-timestamp",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.updated",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: 'Read: {"file_path":"/tmp/app.ts"}',
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.id).toBe("a-complete-same-timestamp");
  });
});

describe("deriveTimelineEntries", () => {
  it("includes proposed plans alongside messages and work entries in chronological order", () => {
    const entries = deriveTimelineEntries(
      [
        {
          id: MessageId.make("message-1"),
          role: "assistant",
          text: "hello",
          createdAt: "2026-02-23T00:00:01.000Z",
          turnId: null,
          updatedAt: "2026-02-23T00:00:01.000Z",
          streaming: false,
        },
      ],
      [
        {
          id: "plan:thread-1:turn:turn-1",
          turnId: TurnId.make("turn-1"),
          planMarkdown: "# Ship it",
          implementedAt: null,
          implementationThreadId: null,
          closedAt: null,
          createdAt: "2026-02-23T00:00:02.000Z",
          updatedAt: "2026-02-23T00:00:02.000Z",
        },
      ],
      [
        {
          id: "work-1",
          createdAt: "2026-02-23T00:00:03.000Z",
          label: "Ran tests",
          tone: "tool",
        },
      ],
    );

    expect(entries.map((entry) => entry.kind)).toEqual(["message", "proposed-plan", "work"]);
    expect(entries[1]).toMatchObject({
      kind: "proposed-plan",
      proposedPlan: {
        planMarkdown: "# Ship it",
        implementedAt: null,
        implementationThreadId: null,
      },
    });
  });
});

describe("deriveWorkLogEntries Antigravity commands", () => {
  const toolCallId = "turn-1:step:3";
  const started = makeActivity({
    id: "antigravity:agy:turn-1:step:3:running",
    kind: "tool.updated",
    summary: "Run command",
    sequence: 1,
    payload: {
      itemType: "command_execution",
      title: "Run command",
      status: "inProgress",
      data: { toolCallId, name: "run_command", arguments: { CommandLine: "make build" } },
    },
  });

  it("carries the live tail on the running row and drops it once the command ends", () => {
    const live = {
      ...started,
      payload: {
        ...(started.payload as Record<string, unknown>),
        detail: "linking",
        data: {
          toolCallId,
          name: "run_command",
          arguments: { CommandLine: "make build" },
          output: "compiling\nlinking",
          live: true,
        },
      },
    };
    const [running] = deriveWorkLogEntries([live]);
    expect(running).toMatchObject({
      command: "make build",
      toolTitle: "Run command",
      toolLifecycleStatus: "inProgress",
      liveOutput: "compiling\nlinking",
    });

    const completed = makeActivity({
      kind: "tool.completed",
      summary: "Run command",
      sequence: 2,
      payload: {
        itemType: "command_execution",
        title: "Run command",
        detail: "compiling",
        data: {
          toolCallId,
          name: "run_command",
          arguments: { CommandLine: "make build" },
          output: "compiling\nlinking\ndone",
          exitCode: 0,
        },
      },
    });
    const entries = deriveWorkLogEntries([live, completed]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ command: "make build", detail: "compiling\nlinking\ndone" });
    expect(entries[0]).not.toHaveProperty("liveOutput");
  });

  it("cleans a row an older build stored raw", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        kind: "tool.completed",
        summary: "run_command",
        payload: {
          itemType: "dynamic_tool_call",
          title: "run_command",
          detail:
            "Created At: 2026-01-02T10:00:00-05:00\nCompleted At: 2026-01-02T10:00:03-05:00\nComm...",
          data: {
            name: "run_command",
            arguments: { CommandLine: "pnpm test" },
            output:
              "Created At: 2026-01-02T10:00:00-05:00\nCompleted At: 2026-01-02T10:00:03-05:00\nCommand exited with code 0.\n\nCommand output:\n12 passed\n",
          },
        },
      }),
    ]);
    expect(entry).toMatchObject({
      toolTitle: "Run command",
      itemType: "command_execution",
      command: "pnpm test",
      detail: "12 passed",
    });
  });
});

describe("deriveWorkLogEntries tools running side by side", () => {
  const frame = (kind: "tool.updated" | "tool.completed", call: string, sequence: number) =>
    makeActivity({
      kind,
      summary: "Run command",
      sequence,
      payload: {
        itemType: "command_execution",
        title: "Run command",
        ...(kind === "tool.updated" ? { status: "inProgress" } : { detail: `${call} done` }),
        data: {
          toolCallId: call,
          command: `run ${call}`,
          ...(kind === "tool.updated" ? { output: `${call} working`, live: true } : {}),
        },
      },
    });

  it("joins each call's end to its own start when their frames interleave", () => {
    const entries = deriveWorkLogEntries([
      frame("tool.updated", "a", 1),
      frame("tool.updated", "b", 2),
      frame("tool.completed", "a", 3),
      frame("tool.completed", "b", 4),
    ]);
    expect(entries.map((entry) => [entry.command, entry.toolLifecycleStatus])).toEqual([
      ["run a", "completed"],
      ["run b", "completed"],
    ]);
    for (const entry of entries) expect(entry).not.toHaveProperty("liveOutput");
  });

  it("leaves a call that has not ended open, with its live output", () => {
    const entries = deriveWorkLogEntries([
      frame("tool.updated", "a", 1),
      frame("tool.updated", "b", 2),
      frame("tool.completed", "a", 3),
    ]);
    expect(entries.map((entry) => [entry.command, entry.toolLifecycleStatus])).toEqual([
      ["run a", "completed"],
      ["run b", "inProgress"],
    ]);
    expect(entries[1]?.liveOutput).toBe("b working");
  });
});

describe("deriveWorkLogEntries full tool output", () => {
  it("keeps output longer than the stored detail for the opened row", () => {
    const stdout = "line\n".repeat(300);
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        kind: "tool.completed",
        summary: "Search",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Search",
          detail: `${stdout.slice(0, 177)}...`,
          data: { toolCallId: "call-1", rawOutput: { stdout, stderr: "warning: slow" } },
        },
      }),
    ]);
    expect(entry?.fullOutput).toBe(`${stdout.trimEnd()}\nwarning: slow`);
  });

  it("adds nothing when the detail already is the whole output", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        kind: "tool.completed",
        summary: "Search",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Search",
          detail: "3 matches",
          data: { toolCallId: "call-2", rawOutput: { stdout: "3 matches" } },
        },
      }),
    ]);
    expect(entry).not.toHaveProperty("fullOutput");
  });
});

describe("deriveWorkLogEntries context window handling", () => {
  it("excludes context window updates from the work log", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "context-1",
        turnId: "turn-1",
        kind: "context-window.updated",
        summary: "Context window updated",
        tone: "info",
      }),
      makeActivity({
        id: "tool-1",
        turnId: "turn-1",
        kind: "tool.completed",
        summary: "Ran command",
        tone: "tool",
      }),
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.label).toBe("Ran command");
  });

  it("keeps context compaction activities as normal work log entries", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "compaction-1",
        turnId: "turn-1",
        kind: "context-compaction",
        summary: "Context compacted",
        tone: "info",
      }),
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.label).toBe("Context compacted");
  });
});

describe("isLatestTurnSettled", () => {
  const latestTurn = {
    turnId: TurnId.make("turn-1"),
    startedAt: "2026-02-27T21:10:00.000Z",
    completedAt: "2026-02-27T21:10:06.000Z",
  } as const;

  it("returns false while the same turn is still active in a running session", () => {
    expect(
      isLatestTurnSettled(latestTurn, {
        status: "running",
        activeTurnId: TurnId.make("turn-1"),
      }),
    ).toBe(false);
  });

  it("returns false while any turn is running to avoid stale latest-turn banners", () => {
    expect(
      isLatestTurnSettled(latestTurn, {
        status: "running",
        activeTurnId: TurnId.make("turn-2"),
      }),
    ).toBe(false);
  });

  it("returns true once the session is no longer running that turn", () => {
    expect(
      isLatestTurnSettled(latestTurn, {
        status: "ready",
        activeTurnId: null,
      }),
    ).toBe(true);
  });

  it("returns false when turn timestamps are incomplete", () => {
    expect(
      isLatestTurnSettled(
        {
          turnId: TurnId.make("turn-1"),
          startedAt: null,
          completedAt: "2026-02-27T21:10:06.000Z",
        },
        null,
      ),
    ).toBe(false);
  });
});

describe("deriveActiveWorkStartedAt", () => {
  const latestTurn = {
    turnId: TurnId.make("turn-1"),
    startedAt: "2026-02-27T21:10:00.000Z",
    completedAt: "2026-02-27T21:10:06.000Z",
  } as const;

  it("prefers the in-flight turn start when the latest turn is not settled", () => {
    expect(
      deriveActiveWorkStartedAt(
        latestTurn,
        {
          status: "running",
          activeTurnId: TurnId.make("turn-1"),
        },
        "2026-02-27T21:11:00.000Z",
      ),
    ).toBe("2026-02-27T21:10:00.000Z");
  });

  it("uses the new send start while the session is running a different turn", () => {
    expect(
      deriveActiveWorkStartedAt(
        latestTurn,
        {
          status: "running",
          activeTurnId: TurnId.make("turn-2"),
        },
        "2026-02-27T21:11:00.000Z",
      ),
    ).toBe("2026-02-27T21:11:00.000Z");
  });

  it("falls back to the previous turn's start when a resumed turn has no local send", () => {
    // Agent auto-resume starts turn-2 server-side without a client send;
    // the elapsed timer must keep counting from the prior turn's start.
    expect(
      deriveActiveWorkStartedAt(
        latestTurn,
        {
          status: "running",
          activeTurnId: TurnId.make("turn-2"),
        },
        null,
      ),
    ).toBe("2026-02-27T21:10:00.000Z");
  });

  it("falls back to sendStartedAt once the latest turn is settled", () => {
    expect(
      deriveActiveWorkStartedAt(
        latestTurn,
        {
          status: "ready",
          activeTurnId: null,
        },
        "2026-02-27T21:11:00.000Z",
      ),
    ).toBe("2026-02-27T21:11:00.000Z");
  });

  it("uses sendStartedAt for a fresh send after the prior turn completed", () => {
    expect(
      deriveActiveWorkStartedAt(
        {
          turnId: TurnId.make("turn-1"),
          startedAt: "2026-02-27T21:10:00.000Z",
          completedAt: "2026-02-27T21:10:06.000Z",
        },
        null,
        "2026-02-27T21:11:00.000Z",
      ),
    ).toBe("2026-02-27T21:11:00.000Z");
  });
});

describe("deriveWorkLogEntries row reuse", () => {
  it("reuses entries for unchanged activities", () => {
    const activities = ["status", "diff", "log"].map((command, index) =>
      makeActivity({
        id: `stable-tool-${index}`,
        kind: "tool.completed",
        sequence: index,
        payload: {
          itemType: "command_execution",
          data: { toolCallId: `stable-tool-${index}`, item: { command: ["git", command] } },
        },
      }),
    );

    const initialEntries = deriveWorkLogEntries(activities.slice(0, 2));
    const appendedEntries = deriveWorkLogEntries(activities);
    expect(appendedEntries[0]).toBe(initialEntries[0]);
    expect(appendedEntries[1]).toBe(initialEntries[1]);
  });

  it("reuses a collapsed tool row while the activities it folds are unchanged", () => {
    const toolPayload = (status: string) => ({
      itemType: "command_execution",
      status,
      data: { toolCallId: "folded-call", item: { command: ["git", "status"] } },
    });
    const updated = makeActivity({
      id: "folded-updated",
      kind: "tool.updated",
      createdAt: "2026-02-23T00:00:01.000Z",
      payload: toolPayload("inProgress"),
    });
    const completed = makeActivity({
      id: "folded-completed",
      kind: "tool.completed",
      createdAt: "2026-02-23T00:00:02.000Z",
      payload: toolPayload("completed"),
    });
    const later = makeActivity({
      id: "folded-later",
      kind: "task.progress",
      createdAt: "2026-02-23T00:00:03.000Z",
      payload: { summary: "Still going" },
    });

    const first = deriveWorkLogEntries([updated, completed]);
    const second = deriveWorkLogEntries([updated, completed, later]);
    expect(first).toHaveLength(1);
    expect(second[0]).toBe(first[0]);
    expect(second[0]?.toolLifecycleStatus).toBe("completed");
  });

  it("orders the shown activities as the full list orders them", () => {
    const at = (second: number) => `2026-02-23T00:00:0${second}.000Z`;
    const activities = [
      makeActivity({ id: "seq-late", kind: "task.progress", createdAt: at(0), sequence: 9 }),
      makeActivity({ id: "hidden", kind: "context-window.updated", createdAt: at(1) }),
      makeActivity({ id: "completed", kind: "task.completed", createdAt: at(2) }),
      makeActivity({ id: "seq-early", kind: "task.progress", createdAt: at(5), sequence: 3 }),
      makeActivity({ id: "progress", kind: "task.progress", createdAt: at(2) }),
      makeActivity({ id: "first", kind: "task.progress", createdAt: at(1) }),
    ];
    // Unsequenced first by time (progress before completed at the same
    // instant), then sequenced by sequence; hidden kinds take no place.
    expect(deriveWorkLogEntries(activities).map((entry) => entry.id)).toEqual([
      "first",
      "progress",
      "completed",
      "seq-early",
      "seq-late",
    ]);
  });
});
