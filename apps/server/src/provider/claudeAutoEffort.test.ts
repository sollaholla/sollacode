import { describe, expect, it } from "vite-plus/test";

import {
  CLAUDE_AUTO_EFFORT_REQUEST_LEVEL,
  CLAUDE_SET_EFFORT_TOOL,
  claudeEffortChangeKeptCache,
  claudeSetEffortReply,
  isClaudeMessagesRequest,
  makeClaudeAutoEffortState,
  pinClaudeRequestEffort,
  readClaudeSetEffortRequest,
  resolveClaudeAutoEffortLevel,
  type ClaudePromptReading,
} from "./claudeAutoEffort.ts";

const MINUTE = 60_000;
const reading = (
  promptTokens: number,
  cacheReadTokens: number,
  atMs: number,
): ClaudePromptReading => ({ promptTokens, cacheReadTokens, atMs });

/** A request as Claude Code 2.1.322 sends it after the level went medium, low, high. */
const requestBody = (topLevel: string, messageEfforts: ReadonlyArray<string | null>) =>
  Buffer.from(
    JSON.stringify({
      model: "claude-fable-5-2",
      messages: [
        { role: "user", content: [{ type: "text", text: 'say "output_config" — ünïcode' }] },
        ...messageEfforts.map((effort) => ({
          role: "system",
          content: [],
          ...(effort === null ? {} : { output_config: { effort } }),
        })),
      ],
      thinking: { type: "adaptive" },
      output_config: { effort: topLevel },
      stream: true,
    }),
  );

describe("the level an Auto turn runs at", () => {
  const base = { resumed: false, nowMs: 100 * MINUTE };
  const warm = reading(200_000, 190_000, 99 * MINUTE);

  it("changes freely when the change rides in the conversation", () => {
    expect(
      resolveClaudeAutoEffortLevel({
        ...base,
        current: "high",
        wanted: "low",
        changeKeepsCache: true,
        lastPrompt: warm,
      }),
    ).toBe("low");
  });

  it("raises through a warm cache but does not lower through one", () => {
    const held = { ...base, changeKeepsCache: false, lastPrompt: warm };
    expect(resolveClaudeAutoEffortLevel({ ...held, current: "medium", wanted: "high" })).toBe(
      "high",
    );
    expect(resolveClaudeAutoEffortLevel({ ...held, current: "high", wanted: "low" })).toBe("high");
  });

  it("lowers when there is no warm cache to lose", () => {
    const cold = { ...base, changeKeepsCache: false, current: "high", wanted: "low" } as const;
    // A new session has sent nothing yet.
    expect(resolveClaudeAutoEffortLevel({ ...cold, lastPrompt: undefined })).toBe("low");
    // The cache has expired.
    expect(resolveClaudeAutoEffortLevel({ ...cold, lastPrompt: reading(200_000, 0, 0) })).toBe(
      "low",
    );
    // A resumed conversation may still be cached by the process before this one.
    expect(resolveClaudeAutoEffortLevel({ ...cold, lastPrompt: undefined, resumed: true })).toBe(
      "high",
    );
  });

  it("starts a resumed session at the level it stopped at", () => {
    expect(makeClaudeAutoEffortState({ resumedLevel: "xhigh", resumed: true })).toMatchObject({
      level: "xhigh",
      workLevel: "xhigh",
    });
    expect(makeClaudeAutoEffortState({ resumedLevel: "max", resumed: true }).level).toBe("medium");
    expect(makeClaudeAutoEffortState({ resumedLevel: undefined, resumed: false }).level).toBe(
      "medium",
    );
  });
});

describe("judging a level change by the next request", () => {
  const before = reading(300_000, 295_000, 10 * MINUTE);

  it("sees the conversation read back from the cache", () => {
    expect(claudeEffortChangeKeptCache(before, reading(304_000, 299_000, 11 * MINUTE))).toBe(true);
  });

  it("sees a restart: only the system prompt and tools were read back", () => {
    expect(claudeEffortChangeKeptCache(before, reading(304_000, 45_000, 11 * MINUTE))).toBe(false);
  });

  it("does not judge what it cannot tell apart", () => {
    // Long enough for the cache to have expired on its own.
    expect(claudeEffortChangeKeptCache(before, reading(304_000, 0, 20 * MINUTE))).toBeUndefined();
    // Compaction rebuilt the conversation.
    expect(
      claudeEffortChangeKeptCache(before, reading(60_000, 40_000, 11 * MINUTE)),
    ).toBeUndefined();
    // A small prompt is mostly system prompt and tools either way.
    expect(
      claudeEffortChangeKeptCache(
        reading(50_000, 45_000, 10 * MINUTE),
        reading(52_000, 45_000, 11 * MINUTE),
      ),
    ).toBeUndefined();
  });
});

describe("set_effort", () => {
  it("is named as the agent sees it", () => {
    expect(CLAUDE_SET_EFFORT_TOOL).toBe("mcp__t3-code__set_effort");
  });

  it("reads a level, or auto as handing the choice back", () => {
    expect(readClaudeSetEffortRequest({ level: "xhigh", reason: "lock ordering" })).toEqual({
      ok: true,
      requested: "xhigh",
    });
    expect(readClaudeSetEffortRequest({ level: "auto" })).toEqual({
      ok: true,
      requested: undefined,
    });
    expect(readClaudeSetEffortRequest({ level: "max" }).ok).toBe(false);
    expect(readClaudeSetEffortRequest(undefined).ok).toBe(false);
  });

  it("tells the agent the change waits for the next message", () => {
    expect(claudeSetEffortReply({ requested: "high", current: "medium" })).toContain(
      "takes effect with the next message",
    );
    expect(claudeSetEffortReply({ requested: "low", current: "high" })).toContain("held back");
    expect(claudeSetEffortReply({ requested: "high", current: "high" })).toContain("stays at high");
    expect(claudeSetEffortReply({ requested: undefined, current: "high" })).toContain("Auto");
  });
});

describe("holding the request-level effort", () => {
  it("rewrites only the request's own value, and leaves the conversation alone", () => {
    const pinned = pinClaudeRequestEffort(requestBody("low", ["medium", "low"]), "high");
    expect(pinned.perMessageEffort).toBe(true);
    const sent = JSON.parse(pinned.body.toString("utf8"));
    expect(sent.output_config).toEqual({ effort: "high" });
    expect(sent.messages.slice(1).map((m: { output_config?: unknown }) => m.output_config)).toEqual(
      [{ effort: "medium" }, { effort: "low" }],
    );
    expect(sent.messages[0].content[0].text).toBe('say "output_config" — ünïcode');
    expect(sent.thinking).toEqual({ type: "adaptive" });
  });

  it("sends the same bytes when the value already matches", () => {
    const body = requestBody(CLAUDE_AUTO_EFFORT_REQUEST_LEVEL, ["medium", "xhigh"]);
    const pinned = pinClaudeRequestEffort(body, CLAUDE_AUTO_EFFORT_REQUEST_LEVEL);
    expect(pinned.body).toBe(body);
    expect(pinned.perMessageEffort).toBe(true);
  });

  it("leaves a request alone when no message carries an effort", () => {
    // Opus 5 and older: the request-level value is the only one there is.
    const body = requestBody("low", [null, null]);
    expect(pinClaudeRequestEffort(body, "high")).toEqual({ body, perMessageEffort: false });
  });

  it("leaves a body it cannot read alone", () => {
    const body = Buffer.from('{"output_config": 1, "output_config": [');
    expect(pinClaudeRequestEffort(body, "high")).toEqual({ body, perMessageEffort: false });
  });

  it("applies to the Messages endpoint only", () => {
    expect(isClaudeMessagesRequest("POST", "/v1/messages?beta=true")).toBe(true);
    expect(isClaudeMessagesRequest("POST", "/v1/messages/count_tokens")).toBe(false);
    expect(isClaudeMessagesRequest("GET", "/v1/messages")).toBe(false);
  });
});
