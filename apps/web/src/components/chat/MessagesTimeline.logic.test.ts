import { appendInterruptedTasksNotice } from "@t3tools/shared/interruptedTasksNotice";
import { formatEditedMessagePrompt, makeEditedMessageId } from "@t3tools/shared/messageEdit";
import {
  buildSollaToolUpdatePrompt,
  SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
} from "@t3tools/shared/sollaToolUpdate";
import { EventId, MessageId, TurnId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { deriveTimelineEntries, deriveWorkLogEntries } from "../../session-logic";
import {
  assistantMessageHasVisibleBody,
  computeStableMessagesTimelineRows,
  computeMessageDurationStart,
  deriveMessagesTimelineRows,
  deriveTimelineMinimapItems,
  isWorkCardRow,
  normalizeCompactToolLabel,
  resolveAssistantMessageCopyState,
  sameSetContents,
  sameTurnFileReferences,
  visibleAssistantMessageText,
} from "./MessagesTimeline.logic";

describe("computeMessageDurationStart", () => {
  it("returns message createdAt when there is no preceding user message", () => {
    const result = computeMessageDurationStart([
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:05Z",
        updatedAt: "2026-01-01T00:00:10Z",
        streaming: false,
      },
    ]);
    expect(result).toEqual(new Map([["a1", "2026-01-01T00:00:05Z"]]));
  });

  it("uses the user message createdAt for the first assistant response", () => {
    const result = computeMessageDurationStart([
      {
        id: "u1",
        role: "user",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        streaming: false,
      },
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:30Z",
        updatedAt: "2026-01-01T00:00:30Z",
        streaming: false,
      },
    ]);

    expect(result).toEqual(
      new Map([
        ["u1", "2026-01-01T00:00:00Z"],
        ["a1", "2026-01-01T00:00:00Z"],
      ]),
    );
  });

  it("uses the previous completed assistant updatedAt for subsequent assistant responses", () => {
    const result = computeMessageDurationStart([
      {
        id: "u1",
        role: "user",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        streaming: false,
      },
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:30Z",
        updatedAt: "2026-01-01T00:00:30Z",
        streaming: false,
      },
      {
        id: "a2",
        role: "assistant",
        createdAt: "2026-01-01T00:00:55Z",
        updatedAt: "2026-01-01T00:00:55Z",
        streaming: false,
      },
    ]);

    expect(result).toEqual(
      new Map([
        ["u1", "2026-01-01T00:00:00Z"],
        ["a1", "2026-01-01T00:00:00Z"],
        ["a2", "2026-01-01T00:00:30Z"],
      ]),
    );
  });

  it("does not advance the boundary for a streaming message", () => {
    const result = computeMessageDurationStart([
      {
        id: "u1",
        role: "user",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        streaming: false,
      },
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:30Z",
        updatedAt: "2026-01-01T00:00:40Z",
        streaming: true,
      },
      {
        id: "a2",
        role: "assistant",
        createdAt: "2026-01-01T00:00:55Z",
        updatedAt: "2026-01-01T00:00:55Z",
        streaming: false,
      },
    ]);

    expect(result).toEqual(
      new Map([
        ["u1", "2026-01-01T00:00:00Z"],
        ["a1", "2026-01-01T00:00:00Z"],
        ["a2", "2026-01-01T00:00:00Z"],
      ]),
    );
  });

  it("resets the boundary on a new user message", () => {
    const result = computeMessageDurationStart([
      {
        id: "u1",
        role: "user",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        streaming: false,
      },
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:30Z",
        updatedAt: "2026-01-01T00:00:30Z",
        streaming: false,
      },
      {
        id: "u2",
        role: "user",
        createdAt: "2026-01-01T00:01:00Z",
        updatedAt: "2026-01-01T00:01:00Z",
        streaming: false,
      },
      {
        id: "a2",
        role: "assistant",
        createdAt: "2026-01-01T00:01:20Z",
        updatedAt: "2026-01-01T00:01:20Z",
        streaming: false,
      },
    ]);

    expect(result).toEqual(
      new Map([
        ["u1", "2026-01-01T00:00:00Z"],
        ["a1", "2026-01-01T00:00:00Z"],
        ["u2", "2026-01-01T00:01:00Z"],
        ["a2", "2026-01-01T00:01:00Z"],
      ]),
    );
  });

  it("handles system messages without affecting the boundary", () => {
    const result = computeMessageDurationStart([
      {
        id: "u1",
        role: "user",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        streaming: false,
      },
      {
        id: "s1",
        role: "system",
        createdAt: "2026-01-01T00:00:01Z",
        updatedAt: "2026-01-01T00:00:01Z",
        streaming: false,
      },
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:30Z",
        updatedAt: "2026-01-01T00:00:30Z",
        streaming: false,
      },
    ]);

    expect(result).toEqual(
      new Map([
        ["u1", "2026-01-01T00:00:00Z"],
        ["s1", "2026-01-01T00:00:00Z"],
        ["a1", "2026-01-01T00:00:00Z"],
      ]),
    );
  });

  it("returns empty map for empty input", () => {
    expect(computeMessageDurationStart([])).toEqual(new Map());
  });
});

describe("normalizeCompactToolLabel", () => {
  it("removes trailing completion wording from command labels", () => {
    expect(normalizeCompactToolLabel("Ran command complete")).toBe("Ran command");
  });

  it("removes trailing completion wording from other labels", () => {
    expect(normalizeCompactToolLabel("Read file completed")).toBe("Read file");
  });
});

describe("resolveAssistantMessageCopyState", () => {
  it("returns enabled copy state for completed assistant messages", () => {
    expect(
      resolveAssistantMessageCopyState({
        showCopyButton: true,
        text: "Ship it",
        streaming: false,
      }),
    ).toEqual({
      text: "Ship it",
      visible: true,
    });
  });

  it("hides copy while an assistant message is still streaming", () => {
    expect(
      resolveAssistantMessageCopyState({
        showCopyButton: true,
        text: "Still streaming",
        streaming: true,
      }),
    ).toEqual({
      text: "Still streaming",
      visible: false,
    });
  });

  it("hides copy for empty completed assistant messages", () => {
    expect(
      resolveAssistantMessageCopyState({
        showCopyButton: true,
        text: "   ",
        streaming: false,
      }),
    ).toEqual({
      text: null,
      visible: false,
    });
  });

  it("hides copy for non-terminal assistant messages", () => {
    expect(
      resolveAssistantMessageCopyState({
        showCopyButton: false,
        text: "Interim thought",
        streaming: false,
      }),
    ).toEqual({
      text: "Interim thought",
      visible: false,
    });
  });
});

describe("visibleAssistantMessageText", () => {
  it("drops newline-only Grok openers and collapses extra blank lines", () => {
    expect(visibleAssistantMessageText("\n")).toBe("");
    expect(visibleAssistantMessageText("\n\n  \n")).toBe("");
    expect(visibleAssistantMessageText("\n\nHello\n\n\n\nworld\n")).toBe("Hello\n\nworld");
  });

  it("leaves out a plan block its plan card already shows", () => {
    const text = "Here is the plan.\n<proposed_plan>\n# Ship it\n</proposed_plan>\n";
    expect(visibleAssistantMessageText(text, new Set(["# Ship it"]))).toBe("Here is the plan.");
    // No card shows it, so it stays readable where it is.
    expect(visibleAssistantMessageText(text)).toContain("# Ship it");
  });
});

describe("deriveMessagesTimelineRows", () => {
  it("omits whitespace-only assistant cards instead of synthesizing Working tool rows", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "user-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:00Z",
          message: {
            id: "user-1" as never,
            role: "user",
            text: "Move to music gen",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            streaming: false,
          },
        },
        {
          id: "blank-assistant-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:01Z",
          message: {
            id: "assistant-blank" as never,
            role: "assistant",
            text: "\n\n",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:01Z",
            updatedAt: "2026-01-01T00:00:01Z",
            streaming: true,
          },
        },
        {
          id: "assistant-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:02Z",
          message: {
            id: "assistant-1" as never,
            role: "assistant",
            text: "Loop is approved.",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:02Z",
            updatedAt: "2026-01-01T00:00:02Z",
            streaming: false,
          },
        },
      ],
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:01Z",
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    expect(rows.map((row) => row.kind)).toEqual(["message", "message", "working"]);
    expect(rows.filter((row) => row.kind === "work")).toEqual([]);
    expect(
      rows.filter((row) => row.kind === "message" && row.message.role === "assistant"),
    ).toEqual([
      expect.objectContaining({
        id: "assistant-entry",
        message: expect.objectContaining({ text: "Loop is approved." }),
      }),
    ]);
  });

  it("draws a plan once, as its card, when the message only carried the plan", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "plan-message-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:01Z",
          message: {
            id: "assistant-plan" as never,
            role: "assistant",
            text: "<proposed_plan>\n# Ship it\n\n- Step one\n</proposed_plan>\n",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:01Z",
            updatedAt: "2026-01-01T00:00:01Z",
            streaming: false,
          },
        },
        {
          id: "plan-entry",
          kind: "proposed-plan",
          createdAt: "2026-01-01T00:00:02Z",
          proposedPlan: {
            id: "plan:thread-1:turn:turn-1:item:proposed-plan-0",
            turnId: "turn-1" as never,
            planMarkdown: "# Ship it\n\n- Step one",
            implementedAt: null,
            implementationThreadId: null,
            closedAt: null,
            createdAt: "2026-01-01T00:00:02Z",
            updatedAt: "2026-01-01T00:00:02Z",
          },
        },
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    expect(rows.map((row) => row.kind)).toEqual(["proposed-plan"]);
  });

  it("keeps provider handoffs visible as separators instead of folding them into work", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "provider-switch",
          kind: "work",
          createdAt: "2026-01-01T00:00:10Z",
          entry: {
            id: "provider-switch",
            createdAt: "2026-01-01T00:00:10Z",
            turnId: "turn-2" as never,
            label: "Switched from Claude to Codex",
            detail: "gpt-5.6-sol · medium effort · Build · Full access",
            tone: "info" as const,
            sourceActivityKind: "provider.handoff.completed",
          },
        },
      ],
      latestTurn: {
        turnId: "turn-2" as never,
        state: "completed",
        startedAt: "2026-01-01T00:00:10Z",
        completedAt: "2026-01-01T00:00:20Z",
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    expect(rows).toEqual([
      expect.objectContaining({
        kind: "provider-transition",
        label: "Switched from Claude to Codex",
        detail: "gpt-5.6-sol · medium effort · Build · Full access",
      }),
    ]);
  });

  it("separates conversations when the user comes back after a long silence", () => {
    const userEntry = (id: string, createdAt: string) => ({
      id: `${id}-entry`,
      kind: "message" as const,
      createdAt,
      message: {
        id: id as never,
        role: "user" as const,
        text: "Hello",
        turnId: null as never,
        createdAt,
        updatedAt: createdAt,
        streaming: false,
      },
    });

    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        userEntry("user-1", "2026-01-01T09:00:00Z"),
        userEntry("user-2", "2026-01-01T09:05:00Z"),
        userEntry("user-3", "2026-01-01T14:00:00Z"),
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
      showConversationBoundaries: true,
    });

    const boundaries = rows.filter((row) => row.kind === "conversation-boundary");
    expect(boundaries).toHaveLength(1);
    // Above the message that opens the new sitting, never above the first line.
    expect(rows.findIndex((row) => row.kind === "conversation-boundary")).toBe(2);
    expect(boundaries[0]?.createdAt).toBe("2026-01-01T14:00:00Z");
  });

  it("does not split a turn where the agent simply worked for a long time", () => {
    // Work entries are not a new conversation however long the gap: only a
    // person coming back starts one, and agents routinely run for hours.
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "user-1-entry",
          kind: "message",
          createdAt: "2026-01-01T09:00:00Z",
          message: {
            id: "user-1" as never,
            role: "user",
            text: "Refactor everything",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T09:00:00Z",
            updatedAt: "2026-01-01T09:00:00Z",
            streaming: false,
          },
        },
        {
          id: "late-work",
          kind: "work",
          createdAt: "2026-01-01T12:00:00Z",
          entry: {
            id: "late-work",
            createdAt: "2026-01-01T12:00:00Z",
            turnId: "turn-1" as never,
            label: "Edited src/index.ts",
            tone: "info" as const,
            sourceActivityKind: "tool.completed",
          },
        },
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
      showConversationBoundaries: true,
    });

    expect(rows.some((row) => row.kind === "conversation-boundary")).toBe(false);
  });

  it("draws no conversation separators in an ordinary thread", () => {
    // Only the orchestrator has one permanent thread holding many separate
    // conversations. Everywhere else the thread *is* the conversation, and a
    // long pause is someone coming back to the same work.
    const userEntry = (id: string, createdAt: string) => ({
      id: `${id}-entry`,
      kind: "message" as const,
      createdAt,
      message: {
        id: id as never,
        role: "user" as const,
        text: "Hello",
        turnId: null as never,
        createdAt,
        updatedAt: createdAt,
        streaming: false,
      },
    });

    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        userEntry("user-1", "2026-01-01T09:00:00Z"),
        userEntry("user-2", "2026-01-01T14:00:00Z"),
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
      // Deliberately omitting showConversationBoundaries: off is the default.
    });

    expect(rows.some((row) => row.kind === "conversation-boundary")).toBe(false);
  });

  it("only enables assistant copy for the terminal assistant message in a turn", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "user-1-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:00Z",
          message: {
            id: "user-1" as never,
            role: "user",
            text: "Write a poem",
            turnId: null,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            streaming: false,
          },
        },
        {
          id: "assistant-thought-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:10Z",
          message: {
            id: "assistant-thought" as never,
            role: "assistant",
            text: "I should ground this first.",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:10Z",
            updatedAt: "2026-01-01T00:00:11Z",
            streaming: false,
          },
        },
        {
          id: "assistant-final-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-final" as never,
            role: "assistant",
            text: "Here is the poem.",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:20Z",
            updatedAt: "2026-01-01T00:00:30Z",
            streaming: false,
          },
        },
      ],
      expandedTurnIds: new Set(["turn-1" as never]),
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    const assistantRows = rows.filter(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "assistant",
    );

    expect(assistantRows).toHaveLength(2);
    expect(assistantRows[0]?.showAssistantCopyButton).toBe(false);
    expect(assistantRows[1]?.showAssistantCopyButton).toBe(true);
  });

  it("marks only the active assistant turn as streaming for copy controls", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "assistant-one-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:10Z",
          message: {
            id: "assistant-one" as never,
            role: "assistant",
            text: "Earlier response.",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:10Z",
            updatedAt: "2026-01-01T00:00:11Z",
            streaming: false,
          },
        },
        {
          id: "assistant-two-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-two" as never,
            role: "assistant",
            text: "Active response.",
            turnId: "turn-2" as never,
            createdAt: "2026-01-01T00:00:20Z",
            updatedAt: "2026-01-01T00:00:30Z",
            streaming: false,
          },
        },
      ],
      latestTurn: {
        turnId: "turn-2" as never,
        state: "running",
        startedAt: "2026-01-01T00:00:19Z",
        completedAt: null,
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    const assistantRows = rows.filter(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "assistant",
    );

    expect(assistantRows[0]?.assistantCopyStreaming).toBe(false);
    expect(assistantRows[1]?.assistantCopyStreaming).toBe(true);
  });

  it("projects assistant diff summaries and user revert counts onto the affected rows", () => {
    const assistantTurnDiffSummary = {
      turnId: "turn-1" as never,
      completedAt: "2026-01-01T00:00:30Z",
      assistantMessageId: "assistant-1" as never,
      checkpointTurnCount: 2,
      checkpointRef: "checkpoint-1" as never,
      status: "ready" as const,
      files: [{ path: "src/index.ts", kind: "modified", additions: 3, deletions: 1 }],
    };

    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "user-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:00Z",
          message: {
            id: "user-1" as never,
            role: "user",
            text: "Do the thing",
            turnId: null,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            streaming: false,
          },
        },
        {
          id: "assistant-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-1" as never,
            role: "assistant",
            text: "Done",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:20Z",
            updatedAt: "2026-01-01T00:00:30Z",
            streaming: false,
          },
        },
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map([
        ["assistant-1" as never, assistantTurnDiffSummary],
      ]),
      revertTurnCountByUserMessageId: new Map([["user-1" as never, 1]]),
    });

    const userRow = rows.find(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "user",
    );
    const assistantRow = rows.find(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "assistant",
    );

    expect(userRow?.revertTurnCount).toBe(1);
    expect(assistantRow?.assistantTurnDiffSummary).toBe(assistantTurnDiffSummary);
  });

  it("withholds the final changed-files panel until the assistant turn settles", () => {
    const assistantMessageId = "assistant-active" as never;
    const turnId = "turn-active" as never;
    const assistantTurnDiffSummary = {
      turnId,
      completedAt: "2026-01-01T00:00:30Z",
      assistantMessageId,
      checkpointTurnCount: 1,
      checkpointRef: "checkpoint-active" as never,
      status: "ready" as const,
      files: [{ path: "src/index.ts", kind: "modified", additions: 3, deletions: 1 }],
    };
    const timelineEntries = [
      {
        id: "assistant-active-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:20Z",
        message: {
          id: assistantMessageId,
          role: "assistant" as const,
          text: "Still working",
          turnId,
          createdAt: "2026-01-01T00:00:20Z",
          updatedAt: "2026-01-01T00:00:30Z",
          streaming: false,
        },
      },
    ];
    const turnDiffSummaryByAssistantMessageId = new Map([
      [assistantMessageId, assistantTurnDiffSummary],
    ]);

    const runningRows = deriveMessagesTimelineRows({
      timelineEntries,
      latestTurn: {
        turnId,
        state: "running",
        startedAt: "2026-01-01T00:00:19Z",
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:19Z",
      turnDiffSummaryByAssistantMessageId,
      revertTurnCountByUserMessageId: new Map(),
    });
    const runningAssistantRow = runningRows.find(
      (row): row is Extract<(typeof runningRows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "assistant",
    );
    expect(runningAssistantRow?.assistantTurnDiffSummary).toBeUndefined();

    const completedRows = deriveMessagesTimelineRows({
      timelineEntries,
      latestTurn: {
        turnId,
        state: "completed",
        startedAt: "2026-01-01T00:00:19Z",
        completedAt: "2026-01-01T00:00:31Z",
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId,
      revertTurnCountByUserMessageId: new Map(),
    });
    const completedAssistantRow = completedRows.find(
      (row): row is Extract<(typeof completedRows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "assistant",
    );
    expect(completedAssistantRow?.assistantTurnDiffSummary).toBe(assistantTurnDiffSummary);
  });

  it("folds settled-turn commentary and work behind a Worked-for row", () => {
    const timelineEntries = [
      {
        id: "user-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:00Z",
        message: {
          id: "user-1" as never,
          role: "user" as const,
          text: "Build it",
          turnId: null,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          streaming: false,
        },
      },
      {
        id: "assistant-thought-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:05Z",
        message: {
          id: "assistant-thought" as never,
          role: "assistant" as const,
          text: "Looking around first.",
          turnId: "turn-1" as never,
          createdAt: "2026-01-01T00:00:05Z",
          updatedAt: "2026-01-01T00:00:06Z",
          streaming: false,
        },
      },
      {
        id: "work-entry-1",
        kind: "work" as const,
        createdAt: "2026-01-01T00:00:08Z",
        entry: {
          id: "work-1",
          createdAt: "2026-01-01T00:00:08Z",
          turnId: "turn-1" as never,
          label: "Ran command",
          tone: "tool" as const,
        },
      },
      {
        id: "assistant-final-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:20Z",
        message: {
          id: "assistant-final" as never,
          role: "assistant" as const,
          text: "Done",
          turnId: "turn-1" as never,
          createdAt: "2026-01-01T00:00:20Z",
          updatedAt: "2026-01-01T00:00:22Z",
          streaming: false,
        },
      },
    ];

    const collapsedRows = deriveMessagesTimelineRows({
      timelineEntries,
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    const foldRow = collapsedRows.find(
      (row): row is Extract<(typeof collapsedRows)[number], { kind: "turn-fold" }> =>
        row.kind === "turn-fold",
    );
    expect(foldRow?.turnId).toBe("turn-1");
    expect(foldRow?.expanded).toBe(false);
    // User message boundary (00:00:00) → terminal message updatedAt (00:00:22).
    expect(foldRow?.label).toBe("Worked for 22s");
    expect(collapsedRows.map((row) => row.id)).toEqual([
      "user-entry",
      "turn-fold:turn-1",
      "assistant-final-entry",
    ]);

    const expandedRows = deriveMessagesTimelineRows({
      timelineEntries,
      expandedTurnIds: new Set(["turn-1" as never]),
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    expect(expandedRows.map((row) => row.id)).toEqual([
      "user-entry",
      "turn-fold:turn-1",
      "assistant-thought-entry",
      "work-entry-1",
      "assistant-final-entry",
    ]);
    expect(
      expandedRows.find((row) => row.kind === "turn-fold" && row.expanded === true),
    ).toBeDefined();
  });

  it("derives a sane duration for a steer-superseded turn with one instant commentary message", () => {
    // A steer ends the previous turn early: its only message completes the
    // instant it is created, and trailing work entries land after it. The
    // fold duration must span from the user message that started the turn to
    // the last entry, not message createdAt → message updatedAt (~0ms).
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "user-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:00Z",
          message: {
            id: "user-1" as never,
            role: "user" as const,
            text: "do it once more",
            turnId: null,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            streaming: false,
          },
        },
        {
          id: "assistant-commentary-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:09Z",
          message: {
            id: "assistant-commentary" as never,
            role: "assistant" as const,
            text: "Kicking off call 1.",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:09Z",
            updatedAt: "2026-01-01T00:00:09Z",
            streaming: false,
          },
        },
        {
          id: "work-entry-1",
          kind: "work",
          createdAt: "2026-01-01T00:00:12Z",
          entry: {
            id: "work-1",
            createdAt: "2026-01-01T00:00:12Z",
            turnId: "turn-1" as never,
            label: "Ran command",
            tone: "tool" as const,
          },
        },
        {
          id: "work-entry-2",
          kind: "work",
          createdAt: "2026-01-01T00:00:12Z",
          entry: {
            id: "work-2",
            createdAt: "2026-01-01T00:00:12Z",
            turnId: "turn-1" as never,
            label: "Read files",
            tone: "tool" as const,
          },
        },
        {
          id: "steer-user-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:14Z",
          message: {
            id: "user-2" as never,
            role: "user" as const,
            text: "actually do 15",
            turnId: null,
            createdAt: "2026-01-01T00:00:14Z",
            updatedAt: "2026-01-01T00:00:14Z",
            streaming: false,
          },
        },
        {
          id: "assistant-next-turn-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:17Z",
          message: {
            id: "assistant-next" as never,
            role: "assistant" as const,
            text: "One down — adjusting.",
            turnId: "turn-2" as never,
            createdAt: "2026-01-01T00:00:17Z",
            updatedAt: "2026-01-01T00:00:17Z",
            streaming: true,
          },
        },
      ],
      latestTurn: {
        turnId: "turn-2" as never,
        state: "running",
        startedAt: "2026-01-01T00:00:14Z",
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:14Z",
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    const foldRow = rows.find(
      (row): row is Extract<(typeof rows)[number], { kind: "turn-fold" }> =>
        row.kind === "turn-fold",
    );
    // User message (00:00:00) → trailing work entry (00:00:12).
    expect(foldRow?.turnId).toBe("turn-1");
    expect(foldRow?.label).toBe("Worked for 12s");
  });

  it("uses latest-turn timings and the stopped label for an interrupted latest turn", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "work-entry-1",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "work-1",
            createdAt: "2026-01-01T00:00:05Z",
            turnId: "turn-1" as never,
            label: "Ran command",
            tone: "tool" as const,
          },
        },
        {
          id: "work-entry-2",
          kind: "work",
          createdAt: "2026-01-01T00:00:06Z",
          entry: {
            id: "work-2",
            createdAt: "2026-01-01T00:00:06Z",
            turnId: "turn-1" as never,
            label: "Read files",
            tone: "tool" as const,
          },
        },
      ],
      latestTurn: {
        turnId: "turn-1" as never,
        state: "interrupted",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:47Z",
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    expect(rows).toEqual([
      expect.objectContaining({
        kind: "turn-fold",
        turnId: "turn-1",
        label: "You stopped after 47s",
        expanded: false,
      }),
    ]);
  });

  it("labels intentional follow-ups separately from unexpected interruptions", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "work-entry-1",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "work-1",
            createdAt: "2026-01-01T00:00:05Z",
            turnId: "turn-1" as never,
            label: "Ran command",
            tone: "tool" as const,
          },
        },
        {
          id: "work-entry-2",
          kind: "work",
          createdAt: "2026-01-01T00:00:06Z",
          entry: {
            id: "work-2",
            createdAt: "2026-01-01T00:00:06Z",
            turnId: "turn-1" as never,
            label: "Continuing with your follow-up",
            sourceActivityKind: "turn.follow-up",
            tone: "tool" as const,
          },
        },
      ],
      latestTurn: {
        turnId: "turn-1" as never,
        state: "interrupted",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:47Z",
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    expect(rows).toEqual([
      expect.objectContaining({
        kind: "turn-fold",
        turnId: "turn-1",
        label: "Continued with your follow-up after 47s",
        expanded: false,
      }),
    ]);
  });

  describe("a turn cut short by the person's own message", () => {
    const work = (id: string, turnId: string, second: number, sourceActivityKind?: string) => ({
      id: `entry-${id}`,
      kind: "work" as const,
      createdAt: `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`,
      entry: {
        id,
        createdAt: `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`,
        turnId: turnId as never,
        label: sourceActivityKind ? "Continuing with your follow-up" : "Ran command",
        ...(sourceActivityKind ? { sourceActivityKind } : {}),
        tone: "tool" as const,
      },
    });
    const followUp = {
      id: "entry-user-2",
      kind: "message" as const,
      createdAt: "2026-01-01T00:00:08Z",
      message: {
        id: "user-2" as never,
        role: "user" as const,
        text: "also check the other file",
        turnId: null,
        createdAt: "2026-01-01T00:00:08Z",
        updatedAt: "2026-01-01T00:00:08Z",
        streaming: false,
      },
    };
    const cutShort = (kind: string) => [
      work("a1", "turn-1", 5),
      work("a2", "turn-1", 6),
      work("a3", "turn-1", 7, kind),
      followUp,
    ];
    const settledFirstTurn = {
      turnId: "turn-1" as never,
      state: "completed" as const,
      startedAt: "2026-01-01T00:00:00Z",
      completedAt: "2026-01-01T00:00:07Z",
    };
    const derive = (
      input: Pick<
        Parameters<typeof deriveMessagesTimelineRows>[0],
        "timelineEntries" | "latestTurn" | "isWorking"
      > & { runningTurnId?: string },
    ) =>
      deriveMessagesTimelineRows({
        timelineEntries: input.timelineEntries,
        latestTurn: input.latestTurn ?? null,
        runningTurnId: (input.runningTurnId ?? null) as never,
        isWorking: input.isWorking,
        activeTurnStartedAt: null,
        turnDiffSummaryByAssistantMessageId: new Map(),
        revertTurnCountByUserMessageId: new Map(),
      });
    const folds = (rows: ReturnType<typeof derive>) =>
      rows.flatMap((row) => (row.kind === "turn-fold" ? [row.label] : []));

    it.each(["turn.follow-up", "queue.message-send-now"])(
      "stays open after %s while the next turn has not started yet",
      (kind) => {
        // The gap: the old turn is settled and the new one has no id yet.
        const rows = derive({
          timelineEntries: cutShort(kind),
          latestTurn: settledFirstTurn,
          isWorking: true,
        });
        expect(folds(rows)).toEqual([]);
        expect(rows.some((row) => row.kind === "work")).toBe(true);
      },
    );

    it.each(["turn.follow-up", "queue.message-send-now", "queue.message-removed"])(
      "draws no row for the %s marker itself",
      (kind) => {
        // The turn is still running, so nothing is folded away.
        const rows = derive({
          timelineEntries: cutShort(kind),
          latestTurn: { ...settledFirstTurn, state: "running", completedAt: null },
          runningTurnId: "turn-1",
          isWorking: true,
        });
        const drawn = rows.flatMap((row) =>
          row.kind === "work" ? row.groupedEntries.map((entry) => entry.id) : [],
        );
        expect(drawn.length).toBeGreaterThan(0);
        expect(drawn).not.toContain("a3");
      },
    );

    it("stays open while the turn that replaced it is running", () => {
      const rows = derive({
        timelineEntries: [...cutShort("turn.follow-up"), work("b1", "turn-2", 10)],
        latestTurn: {
          turnId: "turn-2" as never,
          state: "running",
          startedAt: "2026-01-01T00:00:09Z",
          completedAt: null,
        },
        runningTurnId: "turn-2",
        isWorking: true,
      });
      expect(folds(rows)).toEqual([]);
    });

    it("stays open across several follow-ups in a row", () => {
      const rows = derive({
        timelineEntries: [
          ...cutShort("turn.follow-up"),
          work("b1", "turn-2", 10),
          work("b2", "turn-2", 11),
          work("b3", "turn-2", 12, "turn.follow-up"),
          work("c1", "turn-3", 14),
        ],
        latestTurn: {
          turnId: "turn-3" as never,
          state: "running",
          startedAt: "2026-01-01T00:00:13Z",
          completedAt: null,
        },
        runningTurnId: "turn-3",
        isWorking: true,
      });
      expect(folds(rows)).toEqual([]);
    });

    it("folds with its own label once the work that replaced it settles", () => {
      const rows = derive({
        timelineEntries: [
          ...cutShort("turn.follow-up"),
          work("b1", "turn-2", 10),
          work("b2", "turn-2", 11),
        ],
        latestTurn: {
          turnId: "turn-2" as never,
          state: "completed",
          startedAt: "2026-01-01T00:00:09Z",
          completedAt: "2026-01-01T00:00:12Z",
        },
        isWorking: false,
      });
      expect(folds(rows)).toEqual(["Continued with your follow-up after 2.0s", "Worked for 3.0s"]);
      expect(rows.some((row) => row.kind === "work")).toBe(false);
    });

    it("folds when the replacement never started", () => {
      const rows = derive({
        timelineEntries: cutShort("turn.follow-up"),
        latestTurn: settledFirstTurn,
        isWorking: false,
      });
      expect(folds(rows)).toEqual(["Continued with your follow-up after 7.0s"]);
    });

    it("shows the queued-message handoff when the prior turn is interrupted", () => {
      const rows = derive({
        timelineEntries: cutShort("queue.message-send-now"),
        latestTurn: { ...settledFirstTurn, state: "interrupted" },
        isWorking: false,
      });
      expect(folds(rows)).toEqual(["Paused for your queued message after 7.0s"]);
    });

    it("leaves an ordinary settled turn folded under later work", () => {
      const rows = derive({
        timelineEntries: [
          work("a1", "turn-1", 5),
          work("a2", "turn-1", 6),
          followUp,
          work("b1", "turn-2", 10),
        ],
        latestTurn: {
          turnId: "turn-2" as never,
          state: "running",
          startedAt: "2026-01-01T00:00:09Z",
          completedAt: null,
        },
        runningTurnId: "turn-2",
        isWorking: true,
      });
      expect(folds(rows)).toEqual(["Worked for 1.0s"]);
    });

    describe("folded turns with nothing drawn between them", () => {
      const threeTurns = [
        work("a1", "turn-1", 1),
        work("a2", "turn-1", 3),
        work("b1", "turn-2", 10),
        work("b2", "turn-2", 14),
        work("c1", "turn-3", 20),
        work("c2", "turn-3", 21),
      ];
      const lastTurn = {
        turnId: "turn-3" as never,
        state: "completed" as const,
        startedAt: "2026-01-01T00:00:20Z",
        completedAt: "2026-01-01T00:00:21Z",
      };
      const foldRows = (
        timelineEntries: Parameters<typeof deriveMessagesTimelineRows>[0]["timelineEntries"],
        expandedTurnIds: ReadonlyArray<string> = [],
        latestTurn: Parameters<typeof deriveMessagesTimelineRows>[0]["latestTurn"] = lastTurn,
      ) =>
        deriveMessagesTimelineRows({
          timelineEntries,
          latestTurn,
          expandedTurnIds: new Set(expandedTurnIds) as never,
          isWorking: false,
          activeTurnStartedAt: null,
          turnDiffSummaryByAssistantMessageId: new Map(),
          revertTurnCountByUserMessageId: new Map(),
        }).flatMap((row) => (row.kind === "turn-fold" ? [row] : []));

      it("read as one row that adds their time and opens them all", () => {
        expect(foldRows(threeTurns)).toMatchObject([
          {
            // The first turn's id, so the row is the same row as turns join it.
            id: "turn-fold:turn-1",
            turnIds: ["turn-1", "turn-2", "turn-3"],
            label: "Worked for 7.0s",
            expanded: false,
          },
        ]);
      });

      it("stay one expanded header when opened together, and keep unexpanded neighbours separate", () => {
        expect(
          foldRows(threeTurns, ["turn-1", "turn-2", "turn-3"]).map((row) => [
            row.turnIds,
            row.label,
            row.expanded,
          ]),
        ).toEqual([[["turn-1", "turn-2", "turn-3"], "Worked for 7.0s", true]]);
        // Opening only the first leaves its entries between it and the collapsed rest.
        expect(foldRows(threeTurns, ["turn-1"]).map((row) => [row.turnIds, row.expanded])).toEqual([
          [["turn-1"], true],
          [["turn-2", "turn-3"], false],
        ]);
      });

      it("stays merged when expanded across an invisible marker entry, but not across an unrelated expanded turn's entry", () => {
        const invisibleMarker = {
          id: "entry-removed-1",
          kind: "work" as const,
          createdAt: "2026-01-01T00:00:04Z",
          entry: {
            id: "removed-1",
            createdAt: "2026-01-01T00:00:04Z",
            label: "Removed queued message",
            sourceActivityKind: "queue.message-removed",
            tone: "tool" as const,
          },
        };
        expect(
          foldRows(
            [...threeTurns.slice(0, 2), invisibleMarker, ...threeTurns.slice(2)],
            ["turn-1", "turn-2", "turn-3"],
          ).map((row) => [row.turnIds, row.expanded]),
        ).toEqual([[["turn-1", "turn-2", "turn-3"], true]]);

        // An interleaved visible entry belonging to a separate (non-mergeable) expanded turn
        // must break the active expanded merge chain instead of merging turn-1 and turn-2 across it.
        const interleaved = [
          work("x1", "turn-other", 0),
          work("x-follow", "turn-other", 0, "turn.follow-up"),
          work("a1", "turn-1", 1),
          work("a2", "turn-1", 3),
          work("x2", "turn-other", 5),
          work("b1", "turn-2", 10),
          work("b2", "turn-2", 14),
        ];
        expect(
          foldRows(interleaved, ["turn-other", "turn-1", "turn-2"], null).map((row) => [
            row.turnIds,
            row.expanded,
          ]),
        ).toEqual([
          [["turn-other"], true],
          [["turn-1"], true],
          [["turn-2"], true],
        ]);
      });

      it("do not merge across a reply, or with a fold that says how its turn ended", () => {
        const reply = {
          id: "entry-reply",
          kind: "message" as const,
          createdAt: "2026-01-01T00:00:04Z",
          message: {
            id: "assistant-1" as never,
            role: "assistant" as const,
            text: "First part done.",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:04Z",
            updatedAt: "2026-01-01T00:00:04Z",
            streaming: false,
          },
        };
        expect(
          foldRows([...threeTurns.slice(0, 2), reply, ...threeTurns.slice(2)]).map(
            (row) => row.turnIds,
          ),
        ).toEqual([["turn-1"], ["turn-2", "turn-3"]]);

        expect(
          foldRows(threeTurns, [], { ...lastTurn, state: "interrupted" }).map((row) => [
            row.turnIds,
            row.label,
          ]),
        ).toEqual([
          [["turn-1", "turn-2"], "Worked for 6.0s"],
          [["turn-3"], "You stopped after 1.0s"],
        ]);
      });
    });

    it("does not reach back past a turn that ended on its own", () => {
      const rows = derive({
        timelineEntries: [
          ...cutShort("turn.follow-up"),
          work("b1", "turn-2", 10),
          work("b2", "turn-2", 11),
          {
            ...followUp,
            id: "entry-user-3",
            message: { ...followUp.message, id: "user-3" as never },
          },
          work("c1", "turn-3", 20),
        ],
        latestTurn: {
          turnId: "turn-3" as never,
          state: "running",
          startedAt: "2026-01-01T00:00:19Z",
          completedAt: null,
        },
        runningTurnId: "turn-3",
        isWorking: true,
      });
      expect(folds(rows)).toHaveLength(2);
    });
  });

  it("keeps the previous turn folded while a newly sent message awaits its turn", () => {
    // Right after send, isWorking is true but latestTurn still points at the
    // previous, settled turn — it must stay folded through that window.
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "work-entry-1",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "work-1",
            createdAt: "2026-01-01T00:00:05Z",
            turnId: "turn-1" as never,
            label: "Ran command",
            tone: "tool" as const,
          },
        },
        {
          id: "work-entry-2",
          kind: "work",
          createdAt: "2026-01-01T00:00:06Z",
          entry: {
            id: "work-2",
            createdAt: "2026-01-01T00:00:06Z",
            turnId: "turn-1" as never,
            label: "Read files",
            tone: "tool" as const,
          },
        },
        {
          id: "assistant-final-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-final" as never,
            role: "assistant",
            text: "Done",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:20Z",
            updatedAt: "2026-01-01T00:00:22Z",
            streaming: false,
          },
        },
        {
          id: "user-followup-entry",
          kind: "message",
          createdAt: "2026-01-01T00:01:00Z",
          message: {
            id: "user-followup" as never,
            role: "user",
            text: "yooo",
            turnId: null,
            createdAt: "2026-01-01T00:01:00Z",
            updatedAt: "2026-01-01T00:01:00Z",
            streaming: false,
          },
        },
      ],
      latestTurn: {
        turnId: "turn-1" as never,
        state: "completed",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:22Z",
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:01:00Z",
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    expect(rows.map((row) => row.id)).toEqual([
      "turn-fold:turn-1",
      "assistant-final-entry",
      "user-followup-entry",
      "working-indicator-row",
    ]);
    const finalRow = rows.find((row) => row.id === "assistant-final-entry");
    expect(finalRow?.kind === "message" && finalRow.showAssistantMeta).toBe(true);
  });

  it("keeps a settled turn unfolded while an auto-resume continuation is pending", () => {
    // Agent mode settles each provider turn before the server issues the
    // auto-resume turn; folding in that gap makes the timeline collapse into
    // "Worked for …" and re-expand on every continuation boundary.
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "work-entry-1",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "work-1",
            createdAt: "2026-01-01T00:00:05Z",
            turnId: "turn-1" as never,
            label: "Ran command",
            tone: "tool" as const,
          },
        },
        {
          id: "assistant-final-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-final" as never,
            role: "assistant",
            text: "Continuing…",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:20Z",
            updatedAt: "2026-01-01T00:00:22Z",
            streaming: false,
          },
        },
      ],
      latestTurn: {
        turnId: "turn-1" as never,
        state: "completed",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:22Z",
      },
      isWorking: true,
      pendingContinuation: true,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    expect(rows.some((row) => row.kind === "turn-fold")).toBe(false);
    expect(rows.map((row) => row.id)).toEqual([
      "work-entry-1",
      "assistant-final-entry",
      "working-indicator-row",
    ]);
  });

  it("does not fold the active in-progress turn", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "assistant-thought-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:05Z",
          message: {
            id: "assistant-thought" as never,
            role: "assistant",
            text: "Working on it.",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:05Z",
            updatedAt: "2026-01-01T00:00:06Z",
            streaming: false,
          },
        },
        {
          id: "work-entry-1",
          kind: "work",
          createdAt: "2026-01-01T00:00:08Z",
          entry: {
            id: "work-1",
            createdAt: "2026-01-01T00:00:08Z",
            turnId: "turn-1" as never,
            label: "Ran command",
            tone: "tool" as const,
          },
        },
      ],
      latestTurn: {
        turnId: "turn-1" as never,
        state: "running",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    expect(rows.some((row) => row.kind === "turn-fold")).toBe(false);
    expect(rows.map((row) => row.id)).toEqual([
      "assistant-thought-entry",
      "work-entry-1",
      "working-indicator-row",
    ]);
  });

  it("does not fold the session's running turn when latestTurn regresses", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "previous-work-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:05Z",
          entry: {
            id: "previous-work",
            createdAt: "2026-01-01T00:00:05Z",
            turnId: "turn-1" as never,
            label: "Read files",
            tone: "tool" as const,
          },
        },
        {
          id: "previous-work-entry-2",
          kind: "work",
          createdAt: "2026-01-01T00:00:06Z",
          entry: {
            id: "previous-work-2",
            createdAt: "2026-01-01T00:00:06Z",
            turnId: "turn-1" as never,
            label: "Ran command",
            tone: "tool" as const,
          },
        },
        {
          id: "user-followup-entry",
          kind: "message",
          createdAt: "2026-01-01T00:01:00Z",
          message: {
            id: "user-followup" as never,
            role: "user",
            text: "continue",
            turnId: null,
            createdAt: "2026-01-01T00:01:00Z",
            updatedAt: "2026-01-01T00:01:00Z",
            streaming: false,
          },
        },
        {
          id: "running-work-entry",
          kind: "work",
          createdAt: "2026-01-01T00:01:05Z",
          entry: {
            id: "running-work",
            createdAt: "2026-01-01T00:01:05Z",
            turnId: "turn-2" as never,
            label: "Searched files",
            tone: "tool" as const,
          },
        },
      ],
      latestTurn: {
        turnId: "turn-1" as never,
        state: "completed",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: "2026-01-01T00:00:25Z",
      },
      runningTurnId: "turn-2" as never,
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:01:00Z",
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    expect(rows.filter((row) => row.kind === "turn-fold").map((row) => row.turnId)).toEqual([
      "turn-1",
    ]);
    expect(rows.map((row) => row.id)).toContain("running-work-entry");
  });

  it("only shows assistant metadata on the terminal assistant message", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "assistant-thought-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:10Z",
          message: {
            id: "assistant-thought" as never,
            role: "assistant",
            text: "Checking first.",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:10Z",
            updatedAt: "2026-01-01T00:00:11Z",
            streaming: false,
          },
        },
        {
          id: "assistant-final-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-final" as never,
            role: "assistant",
            text: "Done.",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:20Z",
            updatedAt: "2026-01-01T00:00:30Z",
            streaming: false,
          },
        },
      ],
      expandedTurnIds: new Set(["turn-1" as never]),
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    const assistantRows = rows.filter(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "assistant",
    );

    expect(assistantRows.map((row) => row.showAssistantMeta)).toEqual([false, true]);
  });

  it("withholds assistant metadata while the active turn is still in progress", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "assistant-thought-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:10Z",
          message: {
            id: "assistant-thought" as never,
            role: "assistant",
            text: "Working on it.",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:10Z",
            updatedAt: "2026-01-01T00:00:11Z",
            streaming: false,
          },
        },
      ],
      latestTurn: {
        turnId: "turn-1" as never,
        state: "running",
        startedAt: "2026-01-01T00:00:00Z",
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    const assistantRow = rows.find(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "assistant",
    );

    expect(assistantRow?.showAssistantMeta).toBe(false);
    expect(assistantRow?.showAssistantCopyButton).toBe(false);
  });

  it("models work log overflow expansion as inserted list rows", () => {
    const timelineEntries = [
      {
        id: "work-entry-1",
        kind: "work" as const,
        createdAt: "2026-01-01T00:00:01Z",
        entry: {
          id: "work-1",
          createdAt: "2026-01-01T00:00:01Z",
          label: "read",
          detail: "Reading package.json",
          readImagePath: "/tmp/hidden.png",
          readImageSourceActivityId: "image-receipt",
          tone: "tool" as const,
        },
      },
      {
        id: "work-entry-2",
        kind: "work" as const,
        createdAt: "2026-01-01T00:00:02Z",
        entry: {
          id: "work-2",
          createdAt: "2026-01-01T00:00:02Z",
          label: "edit",
          detail: "Editing MessagesTimeline.tsx",
          tone: "tool" as const,
        },
      },
      {
        id: "work-entry-3",
        kind: "work" as const,
        createdAt: "2026-01-01T00:00:03Z",
        entry: {
          id: "work-3",
          createdAt: "2026-01-01T00:00:03Z",
          label: "test",
          detail: "Running tests",
          tone: "tool" as const,
        },
      },
    ];

    const baseInput = {
      timelineEntries,
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    };
    const collapsedRows = deriveMessagesTimelineRows(baseInput);
    const expandedRows = deriveMessagesTimelineRows({
      ...baseInput,
      expandedWorkGroupIds: new Set(["work-group:work-entry-1"]),
    });

    // Earlier calls read first: the toggle (and its images) above the newest.
    expect(collapsedRows.map((row) => row.id)).toEqual(["work-toggle:work-entry-1", "work-3"]);
    expect(collapsedRows.find((row) => row.kind === "work-toggle")).toMatchObject({
      groupId: "work-group:work-entry-1",
      hiddenCount: 2,
      images: [{ kind: "file", path: "/tmp/hidden.png", sourceActivityId: "image-receipt" }],
      expanded: false,
      onlyToolEntries: true,
    });
    expect(expandedRows.map((row) => row.id)).toEqual([
      "work-toggle:work-entry-1",
      "work-1",
      "work-2",
      "work-3",
    ]);
    expect(expandedRows.find((row) => row.kind === "work-toggle")).toMatchObject({
      expanded: true,
    });
  });
});

describe("automatic answer rows", () => {
  const input = (changed: boolean) => ({
    timelineEntries: deriveTimelineEntries(
      [],
      [],
      deriveWorkLogEntries(
        (
          [
            ["before", "tool.completed", { itemType: "command_execution", detail: "ls" }],
            ["answer", "user-input.auto-answered", { requestId: "request-1", detail: "Staging" }],
            ["after", "tool.completed", { itemType: "command_execution", detail: "pwd" }],
            ...(changed
              ? [["change", "user-input.answer-changed", { requestId: "request-1" }] as const]
              : []),
          ] as const
        ).map(([id, kind, payload], index) => ({
          id: EventId.make(id),
          tone: "tool" as const,
          kind,
          summary: "Ran command",
          payload,
          turnId: null,
          createdAt: `2026-04-01T00:00:0${index}.000Z`,
        })),
      ),
    ),
    isWorking: false,
    activeTurnStartedAt: null,
    turnDiffSummaryByAssistantMessageId: new Map(),
    revertTurnCountByUserMessageId: new Map(),
  });

  it("draws the answer between the calls around it and updates it once changed", () => {
    const first = computeStableMessagesTimelineRows(deriveMessagesTimelineRows(input(false)), {
      byId: new Map(),
      result: [],
    });
    expect(first.result.map(({ kind }) => kind)).toEqual(["work", "automatic-answer", "work"]);
    expect(isWorkCardRow(first.result[1]!)).toBe(true);
    const same = computeStableMessagesTimelineRows(deriveMessagesTimelineRows(input(false)), first);
    expect(same.result[1]).toBe(first.result[1]);
    const changed = computeStableMessagesTimelineRows(
      deriveMessagesTimelineRows(input(true)),
      first,
    );
    expect(changed.result[1]).toMatchObject({ id: "answer", answer: { changed: true } });
  });
});

describe("computeStableMessagesTimelineRows", () => {
  it("returns the previous result when row order and content are unchanged", () => {
    const firstUserMessage = {
      id: "user-1" as never,
      role: "user" as const,
      text: "First",
      turnId: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      streaming: false,
    };
    const secondUserMessage = {
      id: "user-2" as never,
      role: "user" as const,
      text: "Second",
      turnId: null,
      createdAt: "2026-01-01T00:00:10Z",
      updatedAt: "2026-01-01T00:00:10Z",
      streaming: false,
    };

    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "entry-user-1",
          kind: "message",
          createdAt: firstUserMessage.createdAt,
          message: firstUserMessage,
        },
        {
          id: "entry-user-2",
          kind: "message",
          createdAt: secondUserMessage.createdAt,
          message: secondUserMessage,
        },
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    const initial = computeStableMessagesTimelineRows(rows, {
      byId: new Map(),
      result: [],
    });

    const repeated = computeStableMessagesTimelineRows(rows, initial);

    expect(repeated).toBe(initial);
    expect(repeated.result).toBe(initial.result);
  });

  it("reuses work rows when equivalent timeline derivations create new grouped arrays", () => {
    const firstWorkEntry = {
      id: "work-1",
      createdAt: "2026-01-01T00:00:00Z",
      label: "thinking",
      detail: "Inspecting repository state",
      tone: "thinking" as const,
    };
    const secondWorkEntry = {
      id: "work-2",
      createdAt: "2026-01-01T00:00:01Z",
      label: "read",
      detail: "Reading package.json",
      tone: "tool" as const,
    };

    const createRows = () =>
      deriveMessagesTimelineRows({
        timelineEntries: [
          {
            id: "entry-work-1",
            kind: "work",
            createdAt: firstWorkEntry.createdAt,
            entry: firstWorkEntry,
          },
          {
            id: "entry-work-2",
            kind: "work",
            createdAt: secondWorkEntry.createdAt,
            entry: secondWorkEntry,
          },
        ],
        isWorking: false,
        activeTurnStartedAt: null,
        turnDiffSummaryByAssistantMessageId: new Map(),
        revertTurnCountByUserMessageId: new Map(),
      });

    const firstRows = createRows();
    const initial = computeStableMessagesTimelineRows(firstRows, {
      byId: new Map(),
      result: [],
    });
    const secondRows = createRows();

    expect(secondRows[0]).not.toBe(firstRows[0]);

    const repeated = computeStableMessagesTimelineRows(secondRows, initial);

    expect(repeated).toBe(initial);
    expect(repeated.result[0]).toBe(initial.result[0]);
  });

  it("keeps a thinking entry visible inside a tool-call group", () => {
    // A thought is tool-like so it sits beside the calls it narrates, but it
    // has no lifecycle status; the neutral-status filter used to drop it, so
    // a bridge model's comments never rendered (reported 2026-09-01).
    const thought = {
      id: "work-thought",
      createdAt: "2026-09-01T22:54:34.176Z",
      label: "Thinking",
      detail: "Checking whether the live run cleared preflight.",
      tone: "thinking" as const,
    };
    const tool = {
      id: "work-tool",
      createdAt: "2026-09-01T22:54:34.177Z",
      label: "run_shell",
      detail: "cat /tmp/result.json",
      tone: "tool" as const,
      toolLifecycleStatus: "completed" as const,
    };
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        { id: "entry-thought", kind: "work", createdAt: thought.createdAt, entry: thought },
        { id: "entry-tool", kind: "work", createdAt: tool.createdAt, entry: tool },
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
      expandedWorkGroupIds: new Set(["work-group:entry-thought"]),
    });
    const workRowIds = rows
      .filter((row) => row.kind === "work")
      .flatMap((row) => row.groupedEntries.map((entry) => entry.id));
    expect(workRowIds).toEqual(["work-thought", "work-tool"]);
    const toggle = rows.find((row) => row.kind === "work-toggle");
    expect(toggle).toMatchObject({ hiddenCount: 1, onlyToolEntries: true });
  });

  it("draws a thought outside the work group and splits the tool-call chain", () => {
    // A thought explains the calls around it, so it has to be readable without
    // opening the disclosure that hides them. Grouped with the calls it was
    // folded behind the "N tool calls" toggle and never seen, which is how LAN
    // Chat reasoning went missing (reported 2026-09-03).
    const before = {
      id: "work-tool-before",
      createdAt: "2026-09-03T04:00:00.000Z",
      label: "read_file",
      detail: "harness.py",
      tone: "tool" as const,
      toolLifecycleStatus: "completed" as const,
    };
    const thought = {
      id: "work-thought",
      createdAt: "2026-09-03T04:00:01.000Z",
      label: "Thinking",
      detail: "Checking whether the live run cleared preflight.",
      tone: "thinking" as const,
      sourceActivityKind: "reasoning.updated" as const,
    };
    const after = {
      id: "work-tool-after",
      createdAt: "2026-09-03T04:00:02.000Z",
      label: "exec_command",
      detail: "cat /tmp/result.json",
      tone: "tool" as const,
      toolLifecycleStatus: "completed" as const,
    };
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        { id: "entry-tool-before", kind: "work", createdAt: before.createdAt, entry: before },
        { id: "entry-thought", kind: "work", createdAt: thought.createdAt, entry: thought },
        { id: "entry-tool-after", kind: "work", createdAt: after.createdAt, entry: after },
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    expect(rows.map((row) => row.kind)).toEqual(["work", "thought", "work"]);
    const thoughtRow = rows.find((row) => row.kind === "thought");
    expect(thoughtRow).toMatchObject({
      id: "entry-thought",
      text: "Checking whether the live run cleared preflight.",
    });
    // Nothing collapsed: the thought ended the run of calls before it, so
    // neither side reaches the two entries a toggle needs.
    expect(rows.some((row) => row.kind === "work-toggle")).toBe(false);
  });

  it("folds a thought that is the model's own working until it is opened", () => {
    const thought = {
      id: "work-folded-thought",
      createdAt: "2026-09-03T04:00:01.000Z",
      label: "Thinking",
      detail: "**Reading the build log**\n\nThe failure is in the linker step.",
      tone: "thinking" as const,
      sourceActivityKind: "reasoning.updated" as const,
      folded: true,
    };
    const derive = (expandedThoughtIds?: ReadonlySet<string>) =>
      deriveMessagesTimelineRows({
        timelineEntries: [
          { id: "entry-folded", kind: "work", createdAt: thought.createdAt, entry: thought },
        ],
        ...(expandedThoughtIds ? { expandedThoughtIds } : {}),
        isWorking: false,
        activeTurnStartedAt: null,
        turnDiffSummaryByAssistantMessageId: new Map(),
        revertTurnCountByUserMessageId: new Map(),
      });
    expect(derive()).toMatchObject([{ kind: "thought", folded: true, expanded: false }]);
    expect(derive(new Set(["entry-folded"]))).toMatchObject([
      { kind: "thought", folded: true, expanded: true },
    ]);
  });

  it("leaves a titled placeholder reasoning row in the work group", () => {
    // The host defaults an untitled reasoning row's summary to "Thinking", so
    // a row that carries "Thinking" as its literal title over a placeholder
    // body looks identical by heading — and drew a transcript paragraph
    // reading only "Thinking" (seen live from the bridge 2026-09-03).
    const placeholder = {
      id: "work-placeholder",
      createdAt: "2026-09-03T05:01:20.000Z",
      label: "Thinking",
      toolTitle: "Thinking",
      detail: "Thinking",
      tone: "thinking" as const,
      sourceActivityKind: "reasoning.updated" as const,
    };
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "entry-placeholder",
          kind: "work",
          createdAt: placeholder.createdAt,
          entry: placeholder,
        },
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    expect(rows.map((row) => row.kind)).toEqual(["work"]);
  });

  it("leaves subagent progress in the work group", () => {
    // Only untitled reasoning is the model thinking. Task progress wears the
    // same thinking tone but it is work, and pulling it into the timeline
    // would put a running subagent's every step in the transcript.
    const progress = {
      id: "work-progress",
      createdAt: "2026-09-03T04:00:00.000Z",
      label: "Explored the provider adapters",
      detail: "12 files read",
      tone: "thinking" as const,
      sourceActivityKind: "task.progress" as const,
    };
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        { id: "entry-progress", kind: "work", createdAt: progress.createdAt, entry: progress },
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    expect(rows.map((row) => row.kind)).toEqual(["work"]);
  });

  it("returns a new result when row order changes without content changes", () => {
    const firstUserMessage = {
      id: "user-1" as never,
      role: "user" as const,
      text: "First",
      turnId: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      streaming: false,
    };
    const secondUserMessage = {
      id: "user-2" as never,
      role: "user" as const,
      text: "Second",
      turnId: null,
      createdAt: "2026-01-01T00:00:10Z",
      updatedAt: "2026-01-01T00:00:10Z",
      streaming: false,
    };

    const firstRows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "entry-user-1",
          kind: "message",
          createdAt: firstUserMessage.createdAt,
          message: firstUserMessage,
        },
        {
          id: "entry-user-2",
          kind: "message",
          createdAt: secondUserMessage.createdAt,
          message: secondUserMessage,
        },
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    const initial = computeStableMessagesTimelineRows(firstRows, {
      byId: new Map(),
      result: [],
    });

    const reordered = computeStableMessagesTimelineRows([firstRows[1]!, firstRows[0]!], initial);

    expect(reordered).not.toBe(initial);
    expect(reordered.result).toEqual([initial.result[1], initial.result[0]]);
  });
});

describe("assistantMessageHasVisibleBody", () => {
  const planText = "<proposed_plan>\n# Ship it\n</proposed_plan>\n";
  it.each([
    ["", undefined],
    ["\n", undefined],
    ["\n\n  \n", undefined],
    ["  ﻿\t", undefined],
    ["\n\nHello\n\n\n\nworld\n", undefined],
    ["  x  ", undefined],
    [planText, undefined],
    [planText, new Set(["# Ship it"])],
    [`Here is the plan.\n${planText}`, new Set(["# Ship it"])],
    [planText, new Set(["# Another plan"])],
  ])("agrees with the visible text for %j", (text, shownPlanMarkdowns) => {
    expect(assistantMessageHasVisibleBody({ text }, shownPlanMarkdowns)).toBe(
      visibleAssistantMessageText(text, shownPlanMarkdowns).length > 0,
    );
  });
});

describe("deriveTimelineMinimapItems", () => {
  const message = (id: string, role: "user" | "assistant", text: string) => ({
    kind: "message" as const,
    id,
    createdAt: "2026-01-01T00:00:00Z",
    message: {
      id: id as never,
      role,
      text,
      turnId: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      streaming: false,
    },
    durationStart: "2026-01-01T00:00:00Z",
    showAssistantMeta: false,
    showAssistantCopyButton: false,
    assistantCopyStreaming: false,
  });

  it("previews each user message with the turn's final reply", () => {
    const rows = [
      message("u1", "user", appendInterruptedTasksNotice("  Fix   the\nbuild ", ["Lint"])),
      message("a1", "assistant", "Looking"),
      message("a2", "assistant", "Done:\n  all   green"),
      message("u2", "user", "Thanks"),
    ];
    expect(deriveTimelineMinimapItems(rows)).toEqual([
      { id: "u1", rowIndex: 0, userText: "Fix the build", assistantText: "Done: all green" },
      { id: "u2", rowIndex: 3, userText: "Thanks", assistantText: null },
    ]);
  });

  it("follows a reply as it streams", () => {
    const user = message("u1", "user", "Go");
    const first = deriveTimelineMinimapItems([user, message("a1", "assistant", "Work")]);
    const second = deriveTimelineMinimapItems([user, message("a1", "assistant", "Working on it")]);
    expect(first[0]?.assistantText).toBe("Work");
    expect(second[0]?.assistantText).toBe("Working on it");
  });

  it("previews an edited follow-up message cleanly without raw prompt tags", () => {
    const editId = makeEditedMessageId("u1", "e1");
    const editRow = message(
      editId,
      "user",
      formatEditedMessagePrompt({
        originalText: "Make the button blue",
        editedText: "Make the button emerald",
      }),
    );
    expect(deriveTimelineMinimapItems([editRow])).toEqual([
      { id: editId, rowIndex: 0, userText: "Edited: Make the button emerald", assistantText: null },
    ]);
  });
});

describe("row context collection comparisons", () => {
  it("compares sets by contents and order", () => {
    expect(sameSetContents(new Set(["a", "b"]), new Set(["a", "b"]))).toBe(true);
    expect(sameSetContents(new Set(), new Set())).toBe(true);
    expect(sameSetContents(new Set(["a", "b"]), new Set(["b", "a"]))).toBe(false);
    expect(sameSetContents(new Set(["a"]), new Set(["a", "b"]))).toBe(false);
  });

  it("compares turn file references by their fields", () => {
    const reference = (path: string, sourceMessageId = "m1") => ({
      path,
      name: path,
      kind: "file" as const,
      sourceMessageId,
    });
    const a = new Map([["t1", [reference("x"), reference("y")]]]);
    expect(sameTurnFileReferences(a, new Map([["t1", [reference("x"), reference("y")]]]))).toBe(
      true,
    );
    expect(sameTurnFileReferences(a, new Map([["t1", [reference("x")]]]))).toBe(false);
    expect(sameTurnFileReferences(a, new Map([["t2", [reference("x"), reference("y")]]]))).toBe(
      false,
    );
    expect(
      sameTurnFileReferences(a, new Map([["t1", [reference("x"), reference("y", "m2")]]])),
    ).toBe(false);
  });
});

describe("Solla tool update timeline rows", () => {
  it("projects solla.tools.updated activities as standalone collapsed chip rows outside turn folds and work cards", () => {
    const turnId = TurnId.make("turn-tools-1");
    const prompt = buildSollaToolUpdatePrompt({
      tools: [{ name: "present_ship_it", summary: "Show a Ship it launch button." }],
      hasShellBridge: true,
    });
    const workEntries = deriveWorkLogEntries([
      {
        id: EventId.make("act-tools-1"),
        tone: "info",
        kind: SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
        summary: "New Solla tool: present_ship_it",
        payload: {
          toolNames: ["present_ship_it"],
          prompt,
        },
        turnId,
        createdAt: "2026-04-01T00:00:00.000Z",
      },
      {
        id: EventId.make("act-tool-1"),
        tone: "tool",
        kind: "tool.completed",
        summary: "Read file",
        payload: { itemType: "command_execution", detail: "cat README.md" },
        turnId,
        createdAt: "2026-04-01T00:00:01.000Z",
      },
      {
        id: EventId.make("act-tool-2"),
        tone: "tool",
        kind: "tool.completed",
        summary: "Edit file",
        payload: { itemType: "file_change", detail: "src/app.ts" },
        turnId,
        createdAt: "2026-04-01T00:00:02.000Z",
      },
    ]);
    const timelineEntries = deriveTimelineEntries(
      [
        {
          id: MessageId.make("msg-user-1"),
          role: "user",
          text: "Ship the release",
          turnId: null,
          createdAt: "2026-04-01T00:00:00.000Z",
          updatedAt: "2026-04-01T00:00:00.000Z",
          streaming: false,
        },
        {
          id: MessageId.make("msg-assistant-1"),
          role: "assistant",
          text: "Ready to ship.",
          turnId,
          createdAt: "2026-04-01T00:00:05.000Z",
          updatedAt: "2026-04-01T00:00:05.000Z",
          streaming: false,
        },
      ],
      [],
      workEntries,
    );

    const rows = deriveMessagesTimelineRows({
      timelineEntries,
      latestTurn: {
        turnId,
        state: "completed",
        startedAt: "2026-04-01T00:00:00.000Z",
        completedAt: "2026-04-01T00:00:05.000Z",
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    const toolUpdateRow = rows.find((row) => row.kind === "solla-tool-update");
    expect(toolUpdateRow).toEqual({
      kind: "solla-tool-update",
      id: "act-tools-1",
      createdAt: "2026-04-01T00:00:00.000Z",
      label: "New Solla tool: present_ship_it",
      toolNames: ["present_ship_it"],
      prompt,
    });
    expect(toolUpdateRow && isWorkCardRow(toolUpdateRow)).toBe(false);
    // Appears right after the user message and ahead of the folded assistant turn.
    expect(rows.map((row) => row.kind)).toEqual([
      "message",
      "solla-tool-update",
      "turn-fold",
      "message",
    ]);
  });

  it("drops malformed empty solla.tools.updated activities instead of leaking them into work cards", () => {
    const workEntries = deriveWorkLogEntries([
      {
        id: EventId.make("act-tools-empty"),
        tone: "info",
        kind: SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
        summary: "",
        payload: { prompt: "<solla_tool_update></solla_tool_update>" },
        turnId: TurnId.make("turn-tools-empty"),
        createdAt: "2026-04-01T00:00:00.000Z",
      },
    ]);
    expect(workEntries).toEqual([]);
  });
});
