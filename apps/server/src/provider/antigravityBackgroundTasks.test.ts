import { describe, expect, it } from "vite-plus/test";
import {
  ANTIGRAVITY_BACKGROUND_LIVENESS_INTERVAL_MS,
  ANTIGRAVITY_BACKGROUND_LIVENESS_MAX_MS,
  antigravityLivenessHeartbeatTask,
  antigravitySubagentTaskId,
  antigravityTaskTypeForKind,
  antigravityToolTaskId,
  describeAntigravityBackgroundTool,
  extractSubagentConversationId,
  matchDescendantCommandProcessGroup,
  parseAntigravityParentTranscriptEvent,
  parseAntigravitySubagentTranscriptLine,
  summarizeAntigravityBackgroundTaskOutcome,
} from "./antigravityBackgroundTasks.ts";

describe("antigravityBackgroundTasks", () => {
  it("classifies run_command, schedule, run_workflow, and invoke_subagent", () => {
    expect(antigravityTaskTypeForKind("command")).toBe("local_bash");
    expect(antigravityTaskTypeForKind("schedule")).toBe("local_monitor");
    expect(antigravityTaskTypeForKind("workflow")).toBe("local_agent");
    expect(antigravityTaskTypeForKind("subagent")).toBe("local_agent");

    expect(
      describeAntigravityBackgroundTool({
        name: "run_command",
        args: { CommandLine: "pnpm dev", IsDaemon: true, toolSummary: "Dev server" },
      }),
    ).toEqual({
      kind: "command",
      description: "Dev server",
      immediate: true,
      commandLine: "pnpm dev",
    });

    expect(
      describeAntigravityBackgroundTool({
        name: "run_command",
        args: { CommandLine: "cargo test --release" },
      }),
    ).toEqual({
      kind: "command",
      description: "cargo test --release",
      immediate: false,
      commandLine: "cargo test --release",
    });

    expect(
      describeAntigravityBackgroundTool({
        name: "schedule",
        args: { DurationSeconds: 30, Prompt: "Check build status" },
      }),
    ).toEqual({
      kind: "schedule",
      description: "Timer (30s): Check build status",
      immediate: true,
    });

    expect(
      describeAntigravityBackgroundTool({
        name: "invoke_subagent",
        args: { Role: "Codebase Researcher", TypeName: "research" },
      }),
    ).toEqual({
      kind: "subagent",
      description: "Codebase Researcher",
      immediate: false,
    });

    expect(antigravityToolTaskId("call_1")).toBe("agy-task:call_1");
    expect(antigravitySubagentTaskId("sub-123")).toBe("agy-subagent:sub-123");
  });

  it("parses parent transcript background task start, finish, and subagent events", () => {
    expect(
      parseAntigravityParentTranscriptEvent(
        JSON.stringify({
          step_index: 2,
          type: "GENERIC",
          status: "RUNNING",
          created_at: "2026-11-20T23:36:43Z",
          content:
            "Created At: 2026-11-20\nTool is running as a background task with task id: conv-1/task-2\nTask Description: cargo test\nTask logs are available at: file:///Users/me/.gemini/antigravity-cli/brain/conv-1/.system_generated/tasks/task-2.log\n",
        }),
      ),
    ).toEqual({
      kind: "task_backgrounded",
      nativeTaskId: "conv-1/task-2",
      stepIndex: 2,
      description: "cargo test",
      createdAt: "2026-11-20T23:36:43Z",
    });

    expect(
      parseAntigravityParentTranscriptEvent(
        JSON.stringify({
          step_index: 4,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: "2026-11-20T23:36:46Z",
          content:
            '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-21T04:36:46Z sender=conv-1/task-2 priority=MESSAGE_PRIORITY_HIGH content=Task id "conv-1/task-2" finished with result:\nCommand exited with code 0.\n\nCommand output:\nALL PASSED\n</SYSTEM_MESSAGE>',
        }),
      ),
    ).toEqual({
      kind: "task_finished",
      nativeTaskId: "conv-1/task-2",
      stepIndex: 4,
      failed: false,
      summary: "ALL PASSED",
      createdAt: "2026-11-20T23:36:46Z",
    });

    expect(
      parseAntigravityParentTranscriptEvent(
        JSON.stringify({
          step_index: 5,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: "2026-11-20T23:36:48Z",
          content:
            '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-21T04:36:48Z sender=conv-1/task-9 priority=MESSAGE_PRIORITY_HIGH content=Task id "conv-1/task-9" finished with result:\nCommand exited with code 1.\n\nCommand output:\n=== STEP 2: Walkthrough ===\nCaptured modal dialog\nGUI walkthrough timed out at 240s!\n</SYSTEM_MESSAGE>',
        }),
      ),
    ).toEqual({
      kind: "task_finished",
      nativeTaskId: "conv-1/task-9",
      stepIndex: 5,
      failed: true,
      summary: "Exit 1: Captured modal dialog · GUI walkthrough timed out at 240s!",
      fullOutput:
        "=== STEP 2: Walkthrough ===\nCaptured modal dialog\nGUI walkthrough timed out at 240s!",
      createdAt: "2026-11-20T23:36:48Z",
    });

    expect(
      summarizeAntigravityBackgroundTaskOutcome({
        status: "failed",
        exitCode: 1,
        detail: [
          "=== STEP 2: Full Live GUI Walkthrough ===",
          "Captured & dismissed Warning dialog",
          "ArgumentOutOfRangeException: Index was out of range.",
          "Parameter name: index",
        ].join("\n"),
      }),
    ).toBe("Exit 1: ArgumentOutOfRangeException: Index was out of range. · Parameter name: index");

    expect(
      summarizeAntigravityBackgroundTaskOutcome({
        status: "failed",
        exitCode: 127,
        detail: "",
      }),
    ).toBe("Exit 127");

    expect(
      parseAntigravityParentTranscriptEvent(
        JSON.stringify({
          step_index: 5,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: "2026-11-20T23:36:50Z",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-21T04:36:50Z sender=conv-1/task-3 priority=MESSAGE_PRIORITY_HIGH content=Check CI pipeline\n</SYSTEM_MESSAGE>",
        }),
      ),
    ).toEqual({
      kind: "task_progress",
      nativeTaskId: "conv-1/task-3",
      stepIndex: 5,
      summary: "Check CI pipeline",
      createdAt: "2026-11-20T23:36:50Z",
    });

    expect(
      parseAntigravityParentTranscriptEvent(
        JSON.stringify({
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-20T23:37:38Z",
          content:
            'Created the following subagent:\n{\n  "conversationId":  "802faf6b-89a0-4885-bee2-7bcbd8521776"\n}',
        }),
      ),
    ).toEqual({
      kind: "subagent_created",
      conversationId: "802faf6b-89a0-4885-bee2-7bcbd8521776",
      stepIndex: 2,
      createdAt: "2026-11-20T23:37:38Z",
    });

    expect(
      parseAntigravityParentTranscriptEvent(
        JSON.stringify({
          step_index: 9,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-11-20T23:38:01Z",
          tool_calls: [{ name: "run_command", args: { CommandLine: "echo hi" } }],
        }),
      ),
    ).toEqual({
      kind: "planner_response",
      stepIndex: 9,
      hasToolCalls: true,
      hasContent: false,
      usage: null,
      createdAt: "2026-11-20T23:38:01Z",
    });

    expect(
      parseAntigravityParentTranscriptEvent(
        JSON.stringify({
          step_index: 10,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-20T23:38:02Z",
          content: "Command exited with code 0.\n\nhi",
        }),
      ),
    ).toEqual({
      kind: "tool_result",
      stepIndex: 10,
      createdAt: "2026-11-20T23:38:02Z",
    });

    expect(
      parseAntigravityParentTranscriptEvent(
        JSON.stringify({
          step_index: 11,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-11-20T23:38:15Z",
          input_tokens: 4_200,
          cache_read_tokens: 95_800,
          output_tokens: 610,
          thinking_tokens: 180,
          content: "All done.",
        }),
      ),
    ).toEqual({
      kind: "planner_response",
      stepIndex: 11,
      hasToolCalls: false,
      hasContent: true,
      usage: {
        inputTokens: 4_200,
        outputTokens: 610,
        thinkingTokens: 180,
        cacheReadTokens: 95_800,
        cacheWriteTokens: 0,
        totalTokens: 100_610,
      },
      createdAt: "2026-11-20T23:38:15Z",
    });

    expect(
      parseAntigravityParentTranscriptEvent(
        JSON.stringify({
          step_index: 8,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: "2026-11-20T23:37:42Z",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-21T04:37:41Z sender=802faf6b-89a0-4885-bee2-7bcbd8521776 priority=MESSAGE_PRIORITY_HIGH content=SUB_OK\n</SYSTEM_MESSAGE>",
        }),
      ),
    ).toEqual({
      kind: "subagent_message",
      conversationId: "802faf6b-89a0-4885-bee2-7bcbd8521776",
      stepIndex: 8,
      summary: "SUB_OK",
      createdAt: "2026-11-20T23:37:42Z",
    });

    const multiLineSubagentBody = [
      "## **Code Review Verdict:** Ready after 2 fixes",
      "",
      "1. **Fix retry budget:** Cap backoff at 15 seconds.",
      "2. **Add regression test:** Cover empty history responses.",
    ].join("\n");
    expect(
      parseAntigravityParentTranscriptEvent(
        JSON.stringify({
          step_index: 9,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: "2026-11-20T23:37:50Z",
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-21T04:37:50Z sender=802faf6b-89a0-4885-bee2-7bcbd8521776 priority=MESSAGE_PRIORITY_HIGH content=${multiLineSubagentBody}\n</SYSTEM_MESSAGE>`,
        }),
      ),
    ).toEqual({
      kind: "subagent_message",
      conversationId: "802faf6b-89a0-4885-bee2-7bcbd8521776",
      stepIndex: 9,
      summary: "Code Review Verdict: Ready after 2 fixes",
      fullOutput: multiLineSubagentBody,
      createdAt: "2026-11-20T23:37:50Z",
    });

    // Empty-content or error/cancelled GENERIC steps still advance tool_result watermarks.
    expect(
      parseAntigravityParentTranscriptEvent(
        JSON.stringify({
          step_index: 12,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-20T23:38:16Z",
          content: "",
        }),
      ),
    ).toEqual({
      kind: "tool_result",
      stepIndex: 12,
      createdAt: "2026-11-20T23:38:16Z",
    });

    expect(
      parseAntigravityParentTranscriptEvent(
        JSON.stringify({
          step_index: 13,
          type: "GENERIC",
          status: "ERROR",
          created_at: "2026-11-20T23:38:17Z",
        }),
      ),
    ).toEqual({
      kind: "tool_result",
      stepIndex: 13,
      createdAt: "2026-11-20T23:38:17Z",
    });

    expect(
      parseAntigravityParentTranscriptEvent(
        JSON.stringify({
          step_index: 14,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: "2026-11-20T23:38:18Z",
          content: "<SYSTEM_MESSAGE>\nPeriodic wakeup\n</SYSTEM_MESSAGE>",
        }),
      ),
    ).toEqual({
      kind: "system_message",
      stepIndex: 14,
      createdAt: "2026-11-20T23:38:18Z",
    });

    expect(extractSubagentConversationId('{"conversationId": "abc-123"}')).toBe("abc-123");

    // Reading source code that happens to contain the background-task text must
    // not synthesize a bogus background task.
    expect(
      parseAntigravityParentTranscriptEvent(
        JSON.stringify({
          step_index: 15,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-20T23:38:19Z",
          content:
            'Showing lines 1-10 of 10\n1: const sample = "Tool is running as a background task with task id: fake/task-1";',
        }),
      ),
    ).toEqual({
      kind: "tool_result",
      stepIndex: 15,
      createdAt: "2026-11-20T23:38:19Z",
    });

    // An explicit exit code 0 stays completed even when stdout mentions "killed".
    expect(
      parseAntigravityParentTranscriptEvent(
        JSON.stringify({
          step_index: 16,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: "2026-11-20T23:38:20Z",
          content:
            '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-21T04:38:20Z sender=conv-1/task-16 priority=MESSAGE_PRIORITY_HIGH content=Task id "conv-1/task-16" finished with result:\nCommand exited with code 0.\n\nCommand output:\nNo processes were killed; all checks passed.\n</SYSTEM_MESSAGE>',
        }),
      ),
    ).toEqual({
      kind: "task_finished",
      nativeTaskId: "conv-1/task-16",
      stepIndex: 16,
      failed: false,
      summary: "No processes were killed; all checks passed.",
      createdAt: "2026-11-20T23:38:20Z",
    });
  });

  it("parses subagent transcript PLANNER_RESPONSE and SYSTEM_MESSAGE lines", () => {
    expect(
      parseAntigravitySubagentTranscriptLine(
        JSON.stringify({
          step_index: 12,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-22T00:07:45Z sender=parent-conv-1 priority=MESSAGE_PRIORITY_HIGH content=Follow up\n</SYSTEM_MESSAGE>",
        }),
      ),
    ).toEqual({
      stepIndex: 12,
      toolUsesDelta: 0,
      tokensDelta: 0,
      lastToolName: undefined,
      summary: undefined,
      sendMessageRecipients: [],
      hasBackgroundableToolCall: false,
      woken: true,
      wokenBySender: "parent-conv-1",
      plannerEnded: false,
    });

    expect(
      parseAntigravitySubagentTranscriptLine(
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          input_tokens: 7100,
          cache_read_tokens: 900,
          output_tokens: 55,
          tool_calls: [{ name: "read_file", args: { Path: "/Users/me/project/index.ts" } }],
        }),
      ),
    ).toEqual({
      stepIndex: 1,
      toolUsesDelta: 1,
      tokensDelta: 8055,
      lastToolName: "read_file",
      summary: "read_file: /Users/me/project/index.ts",
      sendMessageRecipients: [],
      hasBackgroundableToolCall: false,
      woken: false,
      wokenBySender: undefined,
      plannerEnded: false,
    });

    expect(
      parseAntigravitySubagentTranscriptLine(
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          input_tokens: 300,
          cache_read_tokens: 700,
          output_tokens: 20,
          tool_calls: [
            { name: "send_message", args: { Recipient: "parent-conv-1", Message: "SUB_OK" } },
            { name: "manage_task", args: { Action: "kill", TaskId: "t-1" } },
          ],
        }),
      ),
    ).toEqual({
      stepIndex: 2,
      toolUsesDelta: 2,
      tokensDelta: 1020,
      lastToolName: "manage_task",
      summary: "Running manage_task",
      replyOutput: "SUB_OK",
      sendMessageRecipients: ["parent-conv-1"],
      hasBackgroundableToolCall: false,
      woken: false,
      wokenBySender: undefined,
      plannerEnded: false,
    });

    expect(
      parseAntigravitySubagentTranscriptLine(
        JSON.stringify({
          step_index: 3,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          input_tokens: 300,
          cache_read_tokens: 700,
          output_tokens: 20,
          tool_calls: [
            { name: "run_command", args: { CommandLine: "sleep 10" } },
            {
              name: "send_message",
              args: { Recipient: "parent-conv-1", Message: "Still running" },
            },
          ],
        }),
      ),
    ).toEqual({
      stepIndex: 3,
      toolUsesDelta: 2,
      tokensDelta: 1020,
      lastToolName: "send_message",
      summary: "Running send_message",
      replyOutput: "Still running",
      sendMessageRecipients: ["parent-conv-1"],
      hasBackgroundableToolCall: true,
      woken: false,
      wokenBySender: undefined,
      plannerEnded: false,
    });

    expect(
      parseAntigravitySubagentTranscriptLine(
        JSON.stringify({
          step_index: 4,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          input_tokens: 400,
          cache_read_tokens: 7600,
          output_tokens: 45,
          content: "I have replied to the caller agent with `SUB_OK`.",
        }),
      ),
    ).toEqual({
      stepIndex: 4,
      toolUsesDelta: 0,
      tokensDelta: 8045,
      lastToolName: undefined,
      summary: "I have replied to the caller agent with `SUB_OK`.",
      sendMessageRecipients: [],
      hasBackgroundableToolCall: false,
      woken: false,
      wokenBySender: undefined,
      plannerEnded: true,
    });
  });

  it("matches only a unique descendant command process group for targeted stopTask", () => {
    const psOutput = [
      "  100   1  100 node server.mjs",
      "  200 100  100 /opt/homebrew/bin/agy acp --stdio",
      "  210 200  210 zsh -c sleep 30 && echo FIRST",
      "  211 210  210 sleep 30",
      "  220 200  220 zsh -c sleep 60 && echo SECOND",
      "  300   1  300 zsh -c sleep 30 && echo FIRST",
    ].join("\n");

    expect(
      matchDescendantCommandProcessGroup({
        rootPid: 200,
        protectedPid: 100,
        commandLine: "sleep 30 && echo FIRST",
        psOutput,
      }),
    ).toBe(210);

    expect(
      matchDescendantCommandProcessGroup({
        rootPid: 200,
        protectedPid: 100,
        commandLine: "sleep 60 && echo SECOND",
        psOutput,
      }),
    ).toBe(220);

    // Unrelated command not under rootPid does not match.
    expect(
      matchDescendantCommandProcessGroup({
        rootPid: 200,
        protectedPid: 100,
        commandLine: "echo MISSING",
        psOutput,
      }),
    ).toBeNull();
  });
});

describe("antigravityLivenessHeartbeatTask", () => {
  const minute = 60_000;
  const task = (status: string, startedAtMillis: number) => ({ status, startedAtMillis });

  it("vouches for the newest running task once a minute", () => {
    const old = task("running", 0);
    const newer = task("running", 5 * minute);
    const tasks = [old, newer, task("completed", 9 * minute)];
    expect(
      antigravityLivenessHeartbeatTask(tasks, { nowMillis: 20 * minute, lastHeartbeatAtMillis: 0 }),
    ).toBe(newer);
    expect(
      antigravityLivenessHeartbeatTask(tasks, {
        nowMillis: 20 * minute,
        lastHeartbeatAtMillis: 20 * minute - ANTIGRAVITY_BACKGROUND_LIVENESS_INTERVAL_MS + 1,
      }),
    ).toBeNull();
  });

  it("says nothing when no task is running", () => {
    expect(
      antigravityLivenessHeartbeatTask([task("completed", 0), task("stopped", 0)], {
        nowMillis: 10 * minute,
        lastHeartbeatAtMillis: 0,
      }),
    ).toBeNull();
  });

  it("stops vouching for a task older than the cap, so a wedged one still gets restarted", () => {
    const now = ANTIGRAVITY_BACKGROUND_LIVENESS_MAX_MS + 10 * minute;
    expect(
      antigravityLivenessHeartbeatTask([task("running", 0)], {
        nowMillis: now,
        lastHeartbeatAtMillis: 0,
      }),
    ).toBeNull();
    const fresh = task("running", now - minute);
    expect(
      antigravityLivenessHeartbeatTask([task("running", 0), fresh], {
        nowMillis: now,
        lastHeartbeatAtMillis: 0,
      }),
    ).toBe(fresh);
  });
});
