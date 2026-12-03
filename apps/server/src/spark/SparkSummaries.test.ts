import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { SparkMessageRow } from "./sparkFeed.ts";
import { SUMMARY_MIN_CHARS, automaticSummaryModel, messagesToSummarize } from "./SparkSummaries.ts";

const now = Date.parse("2026-01-01T01:00:00.000Z");
const long = "Ran the suite, fixed two flaky tests, and pushed the branch. ".repeat(8);

const row = (
  messageId: string,
  role: "user" | "assistant",
  text: string,
  extra: Partial<SparkMessageRow> = {},
): SparkMessageRow => ({
  messageId,
  threadId: "thread-ada",
  role,
  text,
  isStreaming: 0,
  createdAt: "2026-01-01T00:59:00.000Z",
  inputOrigin: null,
  senderThreadId: null,
  senderThreadTitle: null,
  ...extra,
});

const ids = (rows: ReadonlyArray<SparkMessageRow>) => rows.map((entry) => entry.messageId);

describe("messagesToSummarize", () => {
  it("summarizes long updates that answer the app, not the person", () => {
    expect(long.length).toBeGreaterThan(SUMMARY_MIN_CHARS);
    const rows = [
      row("a3", "assistant", long),
      row("u3", "user", "Continue.", { inputOrigin: "agent-loop" }),
      row("a2", "assistant", long),
      row("a1", "assistant", "Short note."),
      row("u1", "user", "Please fix the tests"),
      row("a0", "assistant", long),
    ];
    // a2 and a1 answer the person; a0's request is out of view.
    expect(ids(messagesToSummarize(rows, now))).toEqual(["a3"]);
  });

  it("summarizes replies to another chat but not texts the person sent through Messages", () => {
    const rows = [
      row("a2", "assistant", long),
      row("u2", "user", "From Ops: check logs", {
        senderThreadId: "thread-ops",
        senderThreadTitle: "Ops",
      }),
      row("a1", "assistant", long),
      row("u1", "user", "can you look", {
        senderThreadId: "thread-ada-messages",
        senderThreadTitle: "Ada · Messages",
      }),
    ];
    expect(ids(messagesToSummarize(rows, now))).toEqual(["a2"]);
  });

  it("leaves streaming, short, and old updates alone and ignores the signoff's length", () => {
    const rows = [
      row("a3", "assistant", long, { isStreaming: 1 }),
      row("a2", "assistant", `${"x".repeat(SUMMARY_MIN_CHARS - 20)}\n\nAGENT_STOP`),
      row("a1", "assistant", long, { createdAt: "2025-12-31T00:00:00.000Z" }),
      row("u1", "user", "Continue.", { inputOrigin: "agent-loop" }),
    ];
    expect(ids(messagesToSummarize(rows, now))).toEqual([]);
  });
});

describe("automaticSummaryModel", () => {
  const claude = ProviderDriverKind.make("claudeAgent");
  const codex = ProviderDriverKind.make("codex");
  const antigravity = ProviderDriverKind.make("antigravity");
  const grok = ProviderDriverKind.make("grok");
  const utility = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-luna" };

  it("uses the person's Utility AI model when it is from the agent's provider", () => {
    const haiku = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-haiku-5-5",
    };
    expect(
      automaticSummaryModel({
        chatInstanceId: ProviderInstanceId.make("claudeAgent"),
        chatDriver: claude,
        utility: haiku,
        utilityDriver: claude,
      }),
    ).toEqual(haiku);
  });

  it("uses a fast model from the agent's own provider", () => {
    expect(
      automaticSummaryModel({
        chatInstanceId: ProviderInstanceId.make("claude-work"),
        chatDriver: claude,
        utility,
        utilityDriver: codex,
      }),
    ).toEqual({ instanceId: "claude-work", model: "claude-haiku-4-5" });
    expect(
      automaticSummaryModel({
        chatInstanceId: ProviderInstanceId.make("antigravity"),
        chatDriver: antigravity,
        utility,
        utilityDriver: codex,
      }),
    ).toEqual({ instanceId: "antigravity", model: "gemini-3.8-flash-low" });
    expect(
      automaticSummaryModel({
        chatInstanceId: ProviderInstanceId.make("codex"),
        chatDriver: codex,
        utility,
        utilityDriver: codex,
      }).instanceId,
    ).toBe("codex");
  });

  it("falls back to the Utility AI model, then Claude, for other providers", () => {
    const grokChat = { chatInstanceId: ProviderInstanceId.make("grok"), chatDriver: grok };
    expect(automaticSummaryModel({ ...grokChat, utility, utilityDriver: codex })).toEqual(utility);
    const geminiUtility = {
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-3.8-flash-low",
    };
    expect(
      automaticSummaryModel({
        ...grokChat,
        utility: geminiUtility,
        utilityDriver: antigravity,
      }),
    ).toEqual(geminiUtility);
    expect(
      automaticSummaryModel({
        ...grokChat,
        utility: { instanceId: ProviderInstanceId.make("grok"), model: "grok-4" },
        utilityDriver: grok,
      }),
    ).toEqual({ instanceId: "claudeAgent", model: "claude-haiku-4-5" });
  });
});
