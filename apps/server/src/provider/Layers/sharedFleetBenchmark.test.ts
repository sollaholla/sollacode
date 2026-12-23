// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off globalConsoleInEffect:off - Benchmark harness writes the real tool helper, parses protocol envelopes and prints metrics.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  EnvironmentId,
  EventId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeItemId,
  ThreadId,
  TurnId,
  type ProviderRuntimeEvent,
  type ProviderSendTurnInput,
} from "@t3tools/contracts";
import { isTerminalProviderRefusal } from "@t3tools/shared/agentMode";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { Tool } from "effect/unstable/ai";
import { HttpServerResponse } from "effect/unstable/http";

import { normalizeMcpHttpResponse } from "../../mcp/McpHttpServer.ts";
import { buildSollaProviderInitializationPrompt } from "../../mcp/McpServerInstructions.ts";
import { createMcpShellBridge } from "../../mcp/McpShellBridge.ts";
import { listAllCatalogMcpTools } from "../../mcp/McpToolCatalog.ts";
import { VibeBoardToolkit, VibeToolkit } from "../../mcp/toolkits/vibe/tools.ts";
import type { ProviderAdapterError } from "../Errors.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import {
  publishSharedThreadObservation,
  recordSharedRequestReceipt,
} from "../sharedConversationRegistry.ts";
import { SharedUsageLedger } from "../sharedUsageLedger.ts";
import { makeSharedConversation } from "./sharedConversation.ts";
import { isSharedHost } from "./sharedConversationProtocol.ts";

/**
 * Workloads the other shared benchmarks cannot see: a fleet of chats whose shared
 * agent answers its own tool calls, works on one chat while others wait, receives
 * the same introduction once per chat, and runs into the account's usage limit.
 */

type Adapter = ProviderAdapterShape<ProviderAdapterError>;
type ReplyType = "working" | "waiting" | "update" | "final";

interface PendingEntry {
  readonly chatId: ThreadId;
  readonly requestId: TurnId;
}

interface Envelope {
  readonly type: string;
  readonly chatId?: ThreadId;
  readonly requestId?: TurnId;
  readonly message?: string;
  readonly pending?: ReadonlyArray<PendingEntry>;
}

interface SentPrompt {
  /** Milliseconds since this fleet started. */
  readonly at: number;
  readonly raw: string;
  readonly envelope: Envelope;
}

const bytes = (text: string) => Buffer.byteLength(text);
const settle = Effect.gen(function* () {
  for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;
});

const makeFleet = Effect.fn("makeFleet")(function* (options: {
  readonly provider: string;
  readonly onPrompt?: (prompt: SentPrompt, turnId: TurnId) => void;
}) {
  // The test clock runs on from one scenario to the next.
  const startedAt = yield* Clock.currentTimeMillis;
  const elapsed = Effect.map(Clock.currentTimeMillis, (now) => now - startedAt);
  const provider = ProviderDriverKind.make(options.provider);
  const instanceId = ProviderInstanceId.make(`fleet-${options.provider}`);
  const stream = yield* Queue.unbounded<ProviderRuntimeEvent>();
  const prompts: SentPrompt[] = [];
  const emitted: ProviderRuntimeEvent[] = [];
  let hostId: ThreadId | undefined;
  let turnSeq = 0;
  let eventSeq = 0;
  let activeTurn: TurnId | undefined;

  const emitHost = (
    type: ProviderRuntimeEvent["type"],
    payload: Record<string, unknown>,
    extra?: { readonly itemId?: RuntimeItemId; readonly turnId?: TurnId },
  ) => {
    if (!hostId) return;
    const turnId = extra?.turnId ?? activeTurn;
    Queue.offerUnsafe(stream, {
      eventId: EventId.make(`fleet-event-${++eventSeq}`),
      provider,
      providerInstanceId: instanceId,
      threadId: hostId,
      ...(turnId ? { turnId } : {}),
      ...(extra?.itemId ? { itemId: extra.itemId } : {}),
      createdAt: "2026-01-01T00:00:00.000Z",
      type,
      payload,
    } as unknown as ProviderRuntimeEvent);
    if (type === "turn.completed") activeTurn = undefined;
  };
  const reply = (chatId: ThreadId, requestId: TurnId, type: ReplyType, text?: string) =>
    emitHost("content.delta", {
      streamKind: "assistant_text",
      delta: `${JSON.stringify({ chatId, requestId, type, ...(text ? { text } : {}) })}\n`,
    });

  const session = (threadId: ThreadId, cwd = "/") => ({
    threadId,
    provider,
    providerInstanceId: instanceId,
    status: "ready" as const,
    cwd,
    runtimeMode: "full-access" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  const native = {
    provider,
    capabilities: {
      sessionModelSwitch: "in-session",
      liveSteering: "native",
      messageDeliveryReceipts: false,
    },
    startSession: (input: { readonly threadId: ThreadId; readonly cwd?: string }) =>
      Effect.sync(() => {
        if (isSharedHost(input.threadId)) hostId = input.threadId;
        return session(input.threadId, input.cwd);
      }),
    sendTurn: (input: ProviderSendTurnInput) =>
      Effect.gen(function* () {
        const raw = input.input ?? "";
        const turnId =
          input.liveSteerTarget?.activeTurnId ?? TurnId.make(`fleet-turn-${++turnSeq}`);
        activeTurn = turnId;
        const prompt: SentPrompt = {
          at: yield* elapsed,
          raw,
          envelope: JSON.parse(raw) as Envelope,
        };
        prompts.push(prompt);
        options.onPrompt?.(prompt, turnId);
        return { threadId: input.threadId, turnId };
      }),
    interruptTurn: () => Effect.void,
    respondToRequest: () => Effect.void,
    respondToUserInput: () => Effect.void,
    stopSession: () => Effect.void,
    listSessions: () => Effect.succeed([]),
    hasSession: () => Effect.succeed(false),
    readThread: (threadId: ThreadId) => Effect.succeed({ threadId, turns: [] }),
    rollbackThread: (threadId: ThreadId) => Effect.succeed({ threadId, turns: [] }),
    stopAll: () => Effect.void,
    streamEvents: Stream.fromQueue(stream),
  } as unknown as Adapter;

  const adapter = yield* makeSharedConversation(
    native,
    instanceId,
    "/",
    Effect.succeed(true),
    undefined,
    { usageLedger: new SharedUsageLedger({ nowMs: () => 1_760_000_000_000 }) },
  );
  yield* adapter.streamEvents.pipe(
    Stream.runForEach((event) => Effect.sync(() => emitted.push(event))),
    Effect.forkScoped,
  );
  const start = Effect.fn("fleet.start")(function* (threadId: ThreadId, input: string) {
    yield* adapter.startSession({
      threadId,
      cwd: `/worktrees/${threadId}`,
      runtimeMode: "full-access",
    });
    const { turnId } = yield* adapter.sendTurn({ threadId, input });
    return turnId;
  });
  const advance = Effect.fn("fleet.advance")(function* (ms: number, step = 1_000) {
    yield* settle;
    for (let passed = 0; passed < ms; passed += step) {
      yield* TestClock.adjust(`${Math.min(step, ms - passed)} millis`);
      yield* settle;
    }
  });
  return {
    adapter,
    instanceId,
    startedAt,
    elapsed,
    prompts,
    emitted,
    emitHost,
    reply,
    start,
    advance,
  };
});

const nudges = (prompts: ReadonlyArray<SentPrompt>) =>
  prompts.filter(({ envelope }) => ["eventWake", "statusCheck"].includes(envelope.type));

/** The MCP server's own path for a tool the shared agent called from its shell. */
const answerToolCall = (
  chatId: ThreadId,
  instanceId: ProviderInstanceId,
  toolName: string,
  result: Record<string, unknown>,
) => {
  publishSharedThreadObservation(chatId, { kind: "tool.started", toolName, callId: "1" });
  normalizeMcpHttpResponse(
    HttpServerResponse.jsonUnsafe({ jsonrpc: "2.0", id: 1, result }),
    {
      environmentId: EnvironmentId.make("fleet-environment"),
      threadId: chatId,
      providerSessionId: "fleet-session",
      providerInstanceId: instanceId,
      capabilities: new Set(),
      issuedAt: 0,
    },
    undefined,
    new Map([["1", toolName]]),
  );
};

/** Four chats each hit one tool error and record one submission; one never sends its final. */
const ownToolResults = Effect.gen(function* () {
  const turns = new Map<ThreadId, TurnId>();
  const forgetful = ThreadId.make("own-tools-4");
  let receiptAt = 0;
  let forgottenReceiptNudgeMs: number | null = null;
  const fleet = yield* makeFleet({
    provider: "codex",
    onPrompt: ({ at, envelope }) => {
      const listed = envelope.pending?.some((entry) => entry.chatId === forgetful);
      if (receiptAt > 0 && listed && forgottenReceiptNudgeMs === null) {
        forgottenReceiptNudgeMs = at - receiptAt;
        fleet.reply(forgetful, turns.get(forgetful)!, "final", "Submitted");
      }
    },
  });
  const chats = [1, 2, 3, 4].map((n) => ThreadId.make(`own-tools-${n}`));
  for (const chat of chats) {
    turns.set(chat, yield* fleet.start(chat, `Do task ${chat}`));
    fleet.reply(chat, turns.get(chat)!, "working");
    yield* settle;
  }
  const requests = fleet.prompts.length;
  for (const chat of chats) {
    answerToolCall(chat, fleet.instanceId, "vibe_report_progress", { isError: true, content: [] });
    yield* fleet.advance(2_000, 200);
    fleet.reply(chat, turns.get(chat)!, "update", "Corrected the arguments");
    yield* fleet.advance(8_000);
    if (chat === forgetful) receiptAt = yield* fleet.elapsed;
    answerToolCall(chat, fleet.instanceId, "vibe_submit_work", {
      structuredContent: { status: "recorded", requestId: `submission-${chat}` },
    });
    yield* fleet.advance(2_000, 200);
    if (chat !== forgetful) fleet.reply(chat, turns.get(chat)!, "final", "Submitted");
    yield* fleet.advance(8_000);
  }
  yield* fleet.advance(120_000);
  const finished = fleet.emitted.filter((event) => event.type === "turn.completed");
  return {
    requests,
    toolResultsAnswered: chats.length * 2,
    extraPrompts: fleet.prompts.length - requests,
    extraPromptBytes: nudges(fleet.prompts).reduce((sum, { raw }) => sum + bytes(raw), 0),
    forgottenReceiptNudgeMs,
    completed: finished.length,
  };
});

/** The host works through three chats' worktrees for nine minutes while a fourth is forgotten. */
const busyHost = Effect.gen(function* () {
  const turns = new Map<ThreadId, TurnId>();
  const workedAt = new Map<ThreadId, number>();
  const forgotten = ThreadId.make("busy-forgotten");
  let checksOnWorkedChats = 0;
  let forgottenDetectedMs: number | null = null;
  const fleet = yield* makeFleet({
    provider: "codex",
    onPrompt: ({ at, envelope }) => {
      if (envelope.type !== "statusCheck" && envelope.type !== "eventWake") return;
      for (const { chatId, requestId } of envelope.pending ?? []) {
        if (chatId === forgotten) {
          forgottenDetectedMs ??= at;
          continue;
        }
        if (at - (workedAt.get(chatId) ?? -Infinity) <= 60_000) checksOnWorkedChats += 1;
        fleet.reply(chatId, requestId, "working");
      }
    },
  });
  const worked = [1, 2, 3].map((n) => ThreadId.make(`busy-${n}`));
  for (const chat of [...worked, forgotten]) {
    turns.set(chat, yield* fleet.start(chat, `Do task ${chat}`));
    fleet.reply(chat, turns.get(chat)!, "working");
    yield* fleet.advance(5_000);
  }
  const requests = fleet.prompts.length;
  for (let call = 0; call < 27; call += 1) {
    const chat = worked[call % worked.length]!;
    const itemId = RuntimeItemId.make(`busy-item-${call}`);
    const data = { item: { command: `cd /worktrees/${chat} && pnpm test`, cwd: "/" } };
    const payload = { itemType: "command_execution", title: "Command", data };
    fleet.emitHost("item.started", { ...payload, status: "inProgress" }, { itemId });
    yield* fleet.advance(15_000);
    workedAt.set(chat, yield* fleet.elapsed);
    fleet.emitHost("item.completed", { ...payload, status: "completed" }, { itemId });
    yield* fleet.advance(5_000);
  }
  return {
    requests,
    statusPrompts: nudges(fleet.prompts).length,
    checksOnWorkedChats,
    forgottenDetectedMs,
  };
});

/** Quiet chats that started a minute apart, so each one's check falls due at its own time. */
const staggeredChecks = Effect.gen(function* () {
  let checkedChats = 0;
  const fleet = yield* makeFleet({
    provider: "codex",
    onPrompt: ({ envelope }) => {
      if (envelope.type !== "statusCheck") return;
      for (const { chatId, requestId } of envelope.pending ?? []) {
        checkedChats += 1;
        fleet.reply(chatId, requestId, "working");
      }
    },
  });
  for (let n = 1; n <= 5; n += 1) {
    const chat = ThreadId.make(`staggered-${n}`);
    fleet.reply(chat, yield* fleet.start(chat, `Do task ${chat}`), "working");
    yield* fleet.advance(45_000);
  }
  yield* fleet.advance(20 * 60_000, 5_000);
  return { statusPrompts: nudges(fleet.prompts).length, checkedChats };
});

const HELPER_BLOCK = /^\[Solla host tools\]$[\s\S]*?\[\/Solla host tools\]/gm;
const INTRO_BLOCK = /<solla_initialization[\s\S]*?<\/solla_initialization>/g;

/** Six new chats and two follow-ups each, carrying exactly the text the server attaches. */
const repeatedText = Effect.gen(function* () {
  const directory = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-fleet-"))),
    (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
  );
  const fleet = yield* makeFleet({ provider: "codex" });
  let followUpCopies = 0;
  for (let n = 1; n <= 6; n += 1) {
    const chat = ThreadId.make(`00000000-0000-4000-8000-00000000000${n}`);
    const helper = yield* Effect.promise(() =>
      createMcpShellBridge(
        {
          environmentId: EnvironmentId.make("fleet-environment"),
          threadId: chat,
          providerSessionId: "fleet-session",
          providerInstanceId: fleet.instanceId,
          endpoint: "http://127.0.0.1:1/mcp",
          authorizationHeader: "Bearer fleet",
        },
        directory,
        "darwin",
        { execPath: "/Applications/Example.app/Contents/MacOS/Example" },
      ),
    );
    const introduction = buildSollaProviderInitializationPrompt({
      threadId: chat,
      providerInstanceId: fleet.instanceId,
      hasShellBridge: true,
      sharedMode: { maxSubagents: 0 },
    });
    const turnId = yield* fleet.start(
      chat,
      `Add paging to list ${n}.\n\n${introduction}\n\n${helper}`,
    );
    fleet.reply(chat, turnId, "working");
    yield* settle;
    for (const step of ["Cover the empty page.", "Keep the summary short."]) {
      yield* fleet.adapter.sendTurn({ threadId: chat, input: `${step}\n\n${helper}` });
      // Beyond the one copy that delivers it.
      followUpCopies += fleet.prompts.at(-1)!.raw.split(step).length - 2;
      fleet.reply(chat, turnId, "update", `List ${n} is on its way.`);
      yield* settle;
    }
  }
  const messages = fleet.prompts.map(({ envelope }) => envelope.message ?? "");
  const total = (pattern: RegExp) =>
    messages.flatMap((message) => message.match(pattern) ?? []).reduce((n, s) => n + bytes(s), 0);
  const list = listAllCatalogMcpTools().map(({ name, description }) => ({
    name,
    description: description.slice(0, 500),
  }));
  const toolListReads = messages.filter((m) => m.includes("First turn on this provider")).length;
  return {
    prompts: fleet.prompts.length,
    promptBytes: fleet.prompts.reduce((sum, { raw }) => sum + bytes(raw), 0),
    introductionBytes: total(INTRO_BLOCK),
    toolHelperBytes: total(HELPER_BLOCK),
    followUpCopies,
    toolListReads,
    toolListBytesRequested: toolListReads * bytes(JSON.stringify(list)),
  };
});

const LIMIT_RESET_MS = 30 * 60_000;

/** Five chats hit a session limit that clears after 30 minutes. */
const usageLimit = Effect.gen(function* () {
  const turns = new Map<ThreadId, TurnId>();
  const submitted = ThreadId.make("limit-1");
  const limitStartsAt = 60_000;
  const resetAt = limitStartsAt + LIMIT_RESET_MS;
  let refusedPrompts = 0;
  let repeatedSubmissions = 0;
  let limited = false;
  const refuse = (turnId: TurnId) => {
    fleet.emitHost(
      "account.rate-limits.updated",
      {
        rateLimits: {
          type: "rate_limit_event",
          rate_limit_info: {
            status: "rejected",
            rateLimitType: "five_hour",
            resetsAt: (fleet.startedAt + resetAt) / 1_000,
          },
        },
      },
      { turnId },
    );
    fleet.emitHost(
      "turn.completed",
      { state: "failed", errorMessage: "You've hit your session limit · resets in 30 minutes" },
      { turnId },
    );
  };
  const fleet = yield* makeFleet({
    provider: "claudeAgent",
    onPrompt: ({ at, raw, envelope }, turnId) => {
      if (!limited) return;
      if (at < resetAt) {
        refusedPrompts += 1;
        refuse(turnId);
        return;
      }
      const asked = [
        ...(envelope.pending ?? []),
        ...(envelope.type === "request" || envelope.type === "followUp"
          ? [{ chatId: envelope.chatId!, requestId: envelope.requestId! }]
          : []),
      ];
      for (const { chatId, requestId } of asked) {
        if (chatId === submitted && !raw.includes("submission-1")) repeatedSubmissions += 1;
        fleet.reply(chatId, requestId, "final", "Done");
      }
    },
  });
  // The recovery the server runs for a failed turn: every 15 seconds, at most eight times,
  // unless the provider's words say that trying again cannot work.
  const attempts = new Map<ThreadId, number>();
  let waitingForPerson = 0;
  const retry = Effect.fn("fleet.retry")(function* (threadId: ThreadId) {
    yield* Effect.sleep("15 seconds");
    const input = { threadId, input: `Do task ${threadId}` };
    const send = fleet.adapter.sendTurn(input).pipe(Effect.map((turn) => ({ turn })));
    yield* fleet.adapter.withTurnAdmission!(input, send);
  });
  let seen = 0;
  const recover = Effect.gen(function* () {
    for (; seen < fleet.emitted.length; seen += 1) {
      const event = fleet.emitted[seen]!;
      if (event.type !== "turn.completed" || event.payload.state !== "failed") continue;
      const attempt = (attempts.get(event.threadId) ?? 0) + 1;
      if (attempt > 8 || isTerminalProviderRefusal(event.payload.errorMessage ?? "")) {
        waitingForPerson += 1;
        continue;
      }
      attempts.set(event.threadId, attempt);
      yield* retry(event.threadId).pipe(Effect.ignore, Effect.forkScoped);
    }
  });
  const chats = [1, 2, 3, 4, 5].map((n) => ThreadId.make(`limit-${n}`));
  for (const chat of chats) {
    turns.set(chat, yield* fleet.start(chat, `Do task ${chat}`));
    fleet.reply(chat, turns.get(chat)!, "working");
    yield* settle;
  }
  recordSharedRequestReceipt(submitted, turns.get(submitted)!, {
    kind: "recorded_submission",
    toolName: "vibe_submit_work",
    receiptId: "submission-1",
    summary: "Submitted",
    recordedAt: 0,
  });
  yield* fleet.advance(limitStartsAt);
  const beforeLimit = fleet.prompts.length;
  limited = true;
  refuse(TurnId.make("fleet-turn-1"));
  for (let step = 0; step < 45 * 12; step += 1) {
    yield* fleet.advance(5_000, 5_000);
    yield* recover;
  }
  const completions = fleet.emitted.filter(
    (event) => event.type === "turn.completed" && event.payload.state === "completed",
  );
  const during = fleet.prompts.slice(beforeLimit).filter(({ at }) => at < resetAt);
  return {
    chats: chats.length,
    promptsDuringLimit: during.length,
    refusedPrompts,
    promptsAfterReset: fleet.prompts.length - beforeLimit - during.length,
    resumedByThemselves: new Set(completions.map((event) => event.threadId)).size,
    waitingForPerson,
    repeatedSubmissions,
    chatsToldWhy: new Set(
      fleet.emitted
        .filter((e) => e.type === "runtime.warning" && /usage limit/i.test(e.payload.message))
        .map((event) => event.threadId),
    ).size,
  };
});

const definitionBytes = [
  ...Object.values(VibeToolkit.tools),
  ...Object.values(VibeBoardToolkit.tools),
].reduce(
  (sum, tool) =>
    sum + bytes(JSON.stringify(Tool.getJsonSchema(tool))) + bytes(Tool.getDescription(tool) ?? ""),
  0,
);

describe("Shared mode fleet benchmark", () => {
  it.effect("reports wake-ups, repeated text and usage-limit traffic for a fleet of chats", () =>
    Effect.gen(function* () {
      const report = {
        benchmark: "shared-mode-fleet",
        ownToolResults: yield* ownToolResults.pipe(Effect.scoped),
        busyHost: yield* busyHost.pipe(Effect.scoped),
        staggeredChecks: yield* staggeredChecks.pipe(Effect.scoped),
        repeatedText: yield* repeatedText.pipe(Effect.scoped),
        usageLimit: yield* usageLimit.pipe(Effect.scoped),
        vibeToolDefinitionBytes: definitionBytes,
      };
      console.log(JSON.stringify(report, null, 2));
      assert.equal(report.ownToolResults.completed, 4);
      assert.isNotNull(report.busyHost.forgottenDetectedMs);
    }),
  );
});
