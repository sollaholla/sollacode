import { EventId, type OrchestrationThreadActivity, TurnId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveWorkLogEntries,
  workEntryIndicatesToolFailure,
  workEntryIndicatesToolNeutralStatus,
  workEntryIndicatesToolSuccess,
  workLogEntryIsThought,
  workLogEntryIsToolLike,
  workLogEntryThoughtText,
} from "./workLogDerivation.ts";

function activity(
  overrides: Partial<OrchestrationThreadActivity> &
    Pick<OrchestrationThreadActivity, "id" | "kind">,
): OrchestrationThreadActivity {
  return {
    tone: "tool",
    summary: "Ran command",
    payload: {},
    turnId: TurnId.make("turn-1"),
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("workLogDerivation", () => {
  it("collapses interleaved tool.updated and tool.completed rows by toolCallId", () => {
    const entries = deriveWorkLogEntries([
      activity({
        id: EventId.make("a-1"),
        kind: "tool.updated",
        createdAt: "2026-01-01T00:00:01.000Z",
        payload: {
          title: "Bash",
          itemType: "command_execution",
          status: "inProgress",
          data: { toolCallId: "call-1", command: "bash -lc 'ls -la'" },
        },
      }),
      activity({
        id: EventId.make("a-2"),
        kind: "tool.updated",
        createdAt: "2026-01-01T00:00:02.000Z",
        payload: {
          title: "Read",
          itemType: "file_read",
          status: "inProgress",
          data: { toolCallId: "call-2" },
        },
      }),
      activity({
        id: EventId.make("a-3"),
        kind: "tool.completed",
        createdAt: "2026-01-01T00:00:03.000Z",
        payload: {
          title: "Bash",
          itemType: "command_execution",
          status: "completed",
          detail: "README.md\n<exited with exit code 0>",
          data: { toolCallId: "call-1", command: "bash -lc 'ls -la'" },
        },
      }),
    ]);

    expect(entries).toHaveLength(2);
    expect(entries[0]?.command).toBe("ls -la");
    expect(entries[0]?.rawCommand).toBe("bash -lc 'ls -la'");
    expect(entries[0]?.detail).toBe("README.md");
    expect(workEntryIndicatesToolSuccess(entries[0]!)).toBe(true);
    expect(workEntryIndicatesToolNeutralStatus(entries[1]!)).toBe(true);
  });

  it("classifies untitled reasoning as thought and failure exit codes as tool failure", () => {
    const entries = deriveWorkLogEntries([
      activity({
        id: EventId.make("r-1"),
        kind: "reasoning.updated",
        summary: "Thinking",
        tone: "info",
        payload: { detail: "Let me check the parser edge case." },
      }),
      activity({
        id: EventId.make("t-1"),
        kind: "tool.completed",
        payload: {
          title: "Terminal",
          itemType: "command_execution",
          status: "completed",
          detail: "command not found: foo",
        },
      }),
    ]);

    expect(entries).toHaveLength(2);
    expect(workLogEntryIsThought(entries[0]!)).toBe(true);
    expect(workLogEntryThoughtText(entries[0]!)).toBe("Let me check the parser edge case.");
    expect(workLogEntryThoughtText(entries[1]!)).toBeNull();
    expect(workLogEntryIsToolLike(entries[1]!)).toBe(true);
    expect(workEntryIndicatesToolFailure(entries[1]!)).toBe(true);
    expect(workEntryIndicatesToolSuccess(entries[1]!)).toBe(false);
  });
});
