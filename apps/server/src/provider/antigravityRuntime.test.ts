import {
  EventId,
  ProviderInstanceId,
  ProviderRuntimeEvent,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { parseAntigravityEventLine } from "./antigravityProtocol.ts";
import {
  ANTIGRAVITY_DRIVER_KIND,
  AntigravityThinking,
  EMPTY_ANTIGRAVITY_USAGE_TALLY,
  antigravityContextWindowTokens,
  antigravityTurnUsage,
  diffAntigravityResultUsage,
  foldAntigravityUsage,
  mapAntigravityEvent,
} from "./antigravityRuntime.ts";

const base = {
  eventId: EventId.make("event"),
  provider: ANTIGRAVITY_DRIVER_KIND,
  providerInstanceId: ProviderInstanceId.make("agy"),
  threadId: ThreadId.make("thread"),
  turnId: TurnId.make("turn"),
  createdAt: "2026-09-04T20:00:00.000Z",
};
const decodeEvent = Schema.decodeUnknownSync(ProviderRuntimeEvent);
function map(event: string, payload: unknown) {
  const frame = parseAntigravityEventLine(JSON.stringify({ event, [event]: payload }));
  if (!frame) throw new Error("Missing frame");
  return mapAntigravityEvent(frame, base).map((event) => decodeEvent(event));
}

describe("Antigravity runtime mapping", () => {
  it("emits the DONE text before closing the assistant item", () => {
    const events = map("step_update", {
      step_index: 1,
      state: "DONE",
      step_type: "agent_response",
      text_delta: "\n",
    });
    expect(events.map((event) => event.type)).toEqual(["content.delta", "item.completed"]);
    expect(events[0]?.payload).toEqual({ streamKind: "assistant_text", delta: "\n" });
  });
  it("keeps a partial tool frame and completed output on the same item", () => {
    const partial = map("step_update", {
      step_index: 2,
      state: "ACTIVE",
      step_type: "tool",
      tool_info: { name: "run_command", parameters: { CommandLine: "cat sample.txt" } },
    });
    const completed = map("step_update", {
      step_index: 2,
      state: "DONE",
      step_type: "tool",
      tool_info: { name: "run_command", output: "content" },
    });
    expect(partial[0]?.itemId).toBe(completed[0]?.itemId);
    for (const event of [partial[0], completed[0]]) {
      expect(event?.payload).toMatchObject({ data: { toolCallId: partial[0]?.itemId } });
    }
    expect(completed[0]?.payload).toMatchObject({ status: "completed", detail: "content" });
  });
  it("records a command by its command line, with the report stripped from its output", () => {
    const [event] = map("step_update", {
      step_index: 4,
      state: "DONE",
      step_type: "tool",
      tool_info: {
        name: "run_command",
        parameters: { CommandLine: "pnpm test" },
        output:
          "Created At: 2026-01-02T10:00:00-05:00\nCompleted At: 2026-01-02T10:00:03-05:00\nCommand exited with code 1.\n\nCommand output:\n2 failed\n",
      },
    });
    expect(event?.type).toBe("item.completed");
    expect(event?.payload).toMatchObject({
      itemType: "command_execution",
      title: "Run command",
      status: "failed",
      detail: "2 failed",
      data: { command: "pnpm test", output: "2 failed", exitCode: 1 },
    });
  });
  it("records a file edit as a file change and a Solla tool helper call as that tool", () => {
    const [edit] = map("step_update", {
      step_index: 5,
      state: "DONE",
      step_type: "tool",
      tool_info: { name: "edit_file", parameters: { Path: "/Users/me/project/a.ts" } },
    });
    expect(edit?.payload).toMatchObject({
      itemType: "file_change",
      title: "Edit file",
      status: "completed",
      data: { changes: [{ path: "/Users/me/project/a.ts" }] },
    });
    const [tool] = map("step_update", {
      step_index: 6,
      state: "ACTIVE",
      step_type: "tool",
      tool_info: {
        name: "run_command",
        parameters: {
          CommandLine:
            "'/Users/me/.solla-code/userdata/mcp-tools/thread-abc.cjs' call preview_status",
        },
      },
    });
    expect(tool?.payload).toMatchObject({
      itemType: "mcp_tool_call",
      title: "t3-code · preview_status",
      status: "inProgress",
      data: { item: { server: "t3-code", tool: "preview_status" } },
    });
  });
  it("lets the CLI's own error outrank the output", () => {
    const [event] = map("step_update", {
      step_index: 7,
      state: "DONE",
      step_type: "tool",
      tool_info: {
        name: "read_file",
        parameters: { Path: "/Users/me/project/missing.ts" },
        output: "partial",
        error: { type: "NotFound", message: "no such file" },
      },
    });
    expect(event?.payload).toMatchObject({
      title: "Read file",
      status: "failed",
      detail: "no such file",
      data: { path: "/Users/me/project/missing.ts" },
    });
  });
  it("records a picture read as image_view so clients show it inline", () => {
    const [event] = map("step_update", {
      step_index: 8,
      state: "DONE",
      step_type: "tool",
      tool_info: {
        name: "read_file",
        parameters: { Path: "/Users/me/project/out/preview.png" },
        output:
          "Created At: 2026-11-19\nCompleted At: 2026-11-19\nShowing binary file of type image/png",
      },
    });
    expect(event?.payload).toMatchObject({
      itemType: "image_view",
      title: "Read image",
      status: "completed",
      data: { kind: "read", path: "/Users/me/project/out/preview.png" },
    });
  });
  it.each(["SUCCESS", "ERROR", "CANCELED", "INTERRUPTED", "INVALID"])(
    "maps terminal state %s without duplicating response text",
    (status) => {
      const events = map("result", { status, response: "already streamed" });
      expect(events).toHaveLength(1);
      expect(events[0]?.type).toBe("turn.completed");
    },
  );
  it.each(["WAITING", "RUNNING"])("does not invent completion for %s", (status) => {
    expect(map("result", { status })).toEqual([]);
  });
  it("ignores additive protocol events", () => {
    expect(map("future_event", { version: 2 })).toEqual([]);
  });
});

describe("Antigravity usage tally", () => {
  const usage = {
    inputTokens: 13_713,
    outputTokens: 1,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 13_714,
  };

  it("knows the context window for the model families agy exposes", () => {
    expect(antigravityContextWindowTokens("gemini-3.8-flash-low")).toBe(1_048_576);
    expect(antigravityContextWindowTokens("claude-opus-4-6-thinking")).toBe(200_000);
    expect(antigravityContextWindowTokens("gpt-oss-120b-medium")).toBe(131_072);
    expect(antigravityContextWindowTokens("something-new")).toBeUndefined();
    expect(antigravityContextWindowTokens(null)).toBeUndefined();
  });

  it("reports the latest model call as the live context", () => {
    const step = foldAntigravityUsage({
      tally: EMPTY_ANTIGRAVITY_USAGE_TALLY,
      kind: "step_update",
      usage,
      model: "gemini-3.8-flash-high",
    });
    expect(step.snapshot).toMatchObject({
      usedTokens: 13_714,
      maxTokens: 1_048_576,
      inputTokens: 13_713,
      outputTokens: 1,
      lastUsedTokens: 13_714,
    });
    expect(step.snapshot?.totalProcessedTokens).toBeUndefined();
    expect(step.tally.turnTokens).toBe(13_714);
  });

  it("settles the turn on the result without double counting the steps", () => {
    const first = foldAntigravityUsage({
      tally: EMPTY_ANTIGRAVITY_USAGE_TALLY,
      kind: "step_update",
      usage,
      model: "gemini-3.8-flash-high",
    });
    const second = foldAntigravityUsage({
      tally: first.tally,
      kind: "step_update",
      usage: { ...usage, inputTokens: 20_000, totalTokens: 20_001 },
      model: "gemini-3.8-flash-high",
    });
    const settled = foldAntigravityUsage({
      tally: second.tally,
      kind: "result",
      usage: { ...usage, inputTokens: 33_713, totalTokens: 33_715 },
      model: "gemini-3.8-flash-high",
    });
    expect(second.snapshot).toMatchObject({ usedTokens: 20_001, totalProcessedTokens: 33_715 });
    expect(settled.snapshot).toMatchObject({ usedTokens: 20_001, totalProcessedTokens: 33_715 });
    expect(settled.tally).toMatchObject({ settledTokens: 33_715, turnTokens: 0 });
    const nextTurn = foldAntigravityUsage({
      tally: settled.tally,
      kind: "step_update",
      usage,
      model: "gemini-3.8-flash-high",
    });
    expect(nextTurn.snapshot).toMatchObject({ usedTokens: 13_714, totalProcessedTokens: 47_429 });
  });

  it("falls back to the result usage when no step carried any", () => {
    const settled = foldAntigravityUsage({
      tally: EMPTY_ANTIGRAVITY_USAGE_TALLY,
      kind: "result",
      usage,
      model: "unknown-model",
    });
    expect(settled.snapshot).toMatchObject({ usedTokens: 13_714 });
    expect(settled.snapshot?.maxTokens).toBeUndefined();
  });

  it("produces no snapshot for an empty usage frame", () => {
    const folded = foldAntigravityUsage({
      tally: EMPTY_ANTIGRAVITY_USAGE_TALLY,
      kind: "step_update",
      usage: { ...usage, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      model: "gemini-3.8-flash-high",
    });
    expect(folded.snapshot).toBeNull();
    expect(folded.tally).toEqual(EMPTY_ANTIGRAVITY_USAGE_TALLY);
  });
});

describe("Antigravity cache reads and turn usage", () => {
  // Read off a gemini-4-neon step on agy 1.5.12: total_tokens is input plus
  // output and leaves the 153,804 cached tokens out.
  const cachedStep = {
    inputTokens: 2_132,
    outputTokens: 443,
    thinkingTokens: 151,
    cacheReadTokens: 153_804,
    totalTokens: 2_575,
  };

  it("counts cache reads in the live context", () => {
    const folded = foldAntigravityUsage({
      tally: EMPTY_ANTIGRAVITY_USAGE_TALLY,
      kind: "step_update",
      usage: cachedStep,
      model: "gemini-4-neon",
    });
    expect(folded.snapshot).toMatchObject({
      usedTokens: 156_379,
      cachedInputTokens: 153_804,
      maxTokens: 1_048_576,
    });
  });

  it("does not add cache reads to a total that already holds them", () => {
    const folded = foldAntigravityUsage({
      tally: EMPTY_ANTIGRAVITY_USAGE_TALLY,
      kind: "step_update",
      usage: { ...cachedStep, totalTokens: 156_379 },
      model: "gemini-4-neon",
    });
    expect(folded.snapshot?.usedTokens).toBe(156_379);
  });

  it("records each turn's usage for project statistics", () => {
    expect(antigravityTurnUsage(cachedStep, "gemini-4-neon")).toEqual({
      inputTokens: 2_132,
      cachedInputTokens: 153_804,
      cacheWriteTokens: 0,
      outputTokens: 443,
      reasoningTokens: 151,
      model: "gemini-4-neon",
    });
    expect(
      antigravityTurnUsage(
        { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheReadTokens: 0, totalTokens: 0 },
        "gemini-4-neon",
      ),
    ).toBeNull();
    const [completed] = map("result", {
      status: "SUCCESS",
      usage: {
        input_tokens: 2_132,
        output_tokens: 443,
        thinking_tokens: 151,
        cache_read_tokens: 153_804,
        total_tokens: 2_575,
      },
    });
    expect(completed).toMatchObject({
      type: "turn.completed",
      payload: { turnUsage: { inputTokens: 2_132, cachedInputTokens: 153_804 } },
    });
  });

  it("extracts per-turn deltas from a persistent session's cumulative result usage", () => {
    const turn1 = {
      inputTokens: 9_297,
      outputTokens: 1,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 9_298,
    };
    const turn2Cumulative = {
      inputTokens: 11_424,
      outputTokens: 3,
      thinkingTokens: 0,
      cacheReadTokens: 7_253,
      totalTokens: 11_427,
    };
    expect(diffAntigravityResultUsage(turn1, null)).toEqual(turn1);
    expect(diffAntigravityResultUsage(turn2Cumulative, turn1)).toEqual({
      inputTokens: 2_127,
      outputTokens: 2,
      thinkingTokens: 0,
      cacheReadTokens: 7_253,
      totalTokens: 2_129,
    });
    // A non-cumulative reset falls back safely instead of yielding negative values.
    expect(diffAntigravityResultUsage(turn1, turn2Cumulative)).toEqual(turn1);
  });
});

describe("Antigravity thinking", () => {
  const frame = (fields: Record<string, unknown>) => {
    const parsed = parseAntigravityEventLine(
      JSON.stringify({
        event: "step_update",
        step_update: { step_index: 3, step_type: "agent_response", state: "ACTIVE", ...fields },
      }),
    );
    if (parsed?.kind !== "step_update") throw new Error("Expected a step update");
    return parsed;
  };

  it("reads the thought whether frames carry pieces or the whole so far", () => {
    const pieces = new AntigravityThinking();
    expect(pieces.observe(frame({ thinking: "Checking the " }))).toEqual([]);
    expect(pieces.observe(frame({ thinking: "build log." }))).toEqual([]);
    expect(pieces.observe(frame({ text_delta: "Done." }))).toEqual([
      { stepIndex: 3, text: "Checking the build log." },
    ]);

    const whole = new AntigravityThinking();
    whole.observe(frame({ thinking: "Checking the " }));
    whole.observe(frame({ thinking: "Checking the build log." }));
    expect(whole.observe(frame({ state: "DONE" }))).toEqual([
      { stepIndex: 3, text: "Checking the build log." },
    ]);
  });

  it("publishes a thought once, and flushes one the turn ended on", () => {
    const thinking = new AntigravityThinking();
    thinking.observe(frame({ thinking: "Planning." }));
    expect(thinking.observe(frame({ text_delta: "A" }))).toHaveLength(1);
    expect(thinking.observe(frame({ text_delta: "B" }))).toEqual([]);
    thinking.observe(frame({ step_index: 4, thinking: "Next idea." }));
    expect(thinking.flush()).toEqual([{ stepIndex: 4, text: "Next idea." }]);
    expect(thinking.flush()).toEqual([]);
  });

  it("ignores steps that are not the model's response", () => {
    const thinking = new AntigravityThinking();
    expect(thinking.observe(frame({ step_type: "tool", thinking: "x", state: "DONE" }))).toEqual(
      [],
    );
  });
});
