// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off - Writes the real tool helper to a temp folder and parses the adapter's own envelopes.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { McpCapability } from "../../mcp/McpInvocationContext.ts";
import { clearMcpProviderSession, setMcpProviderSession } from "../../mcp/McpProviderSession.ts";
import { buildSollaProviderInitializationPrompt } from "../../mcp/McpServerInstructions.ts";
import { briefMcpShellBridgeInstructions, createMcpShellBridge } from "../../mcp/McpShellBridge.ts";
import { REVIEWER_POLICY } from "../../vibe/reviewerPolicy.ts";
import { REPEAT_FULL_TEXT_AFTER_MESSAGES, SharedRepeatedText } from "../sharedRepeatedText.ts";
import { makeFleet, settle } from "../testUtils/sharedFleet.ts";

const MINUTE = 60_000;
const FULL_INTRODUCTION = "First turn on this provider";
const FULL_HELPER = "do not read, copy or print the helper's source";

/** The text the server attaches for `threadId`, with the chat's MCP session registered. */
const attachments = Effect.fn("attachments")(function* (
  threadId: ThreadId,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly isElectron?: boolean;
    readonly capabilities?: ReadonlySet<McpCapability>;
  } = {},
) {
  const directory = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-repeated-"))),
    (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
  );
  const config = {
    environmentId: EnvironmentId.make("environment"),
    threadId,
    providerSessionId: "session",
    providerInstanceId: ProviderInstanceId.make("fleet-codex"),
    endpoint: "http://127.0.0.1:1/mcp",
    authorizationHeader: "Bearer test",
    ...(options.capabilities ? { capabilities: options.capabilities } : {}),
  };
  const helper = yield* Effect.promise(() =>
    createMcpShellBridge(config, directory, options.platform ?? "darwin", {
      execPath: "/Applications/Example App.app/Contents/MacOS/Example App",
      ...(options.isElectron === undefined ? {} : { isElectron: options.isElectron }),
    }),
  );
  const tools = { ...config, shellBridgeInstructions: helper };
  setMcpProviderSession(tools);
  yield* Effect.addFinalizer(() => Effect.sync(() => clearMcpProviderSession(threadId)));
  const introduction = buildSollaProviderInitializationPrompt({
    threadId,
    providerInstanceId: config.providerInstanceId,
    hasShellBridge: true,
    sharedMode: { maxSubagents: 0 },
  });
  return { helper, introduction, tools, command: helper.split("\n")[2]!.replace(/ list$/u, "") };
});

const first = (text: string, parts: { introduction: string; helper: string }) =>
  `${text}\n\n${parts.introduction}\n\n${parts.helper}`;

describe("Shared mode repeated text", () => {
  it.effect("sends Solla's introduction and tool rules once for all chats", () =>
    Effect.gen(function* () {
      const [one, two] = [ThreadId.make("repeat-1"), ThreadId.make("repeat-2")];
      const [a, b] = [yield* attachments(one), yield* attachments(two)];
      const fleet = yield* makeFleet({ provider: "codex" });
      const message = (at: number) => fleet.prompts.at(at)!.envelope.message!;

      const turn = yield* fleet.start(one, first("Add paging.", a));
      const ref = /<solla_initialization ref="(\w+)">/u.exec(message(-1))?.[1];
      assert.isDefined(ref);
      assert.include(message(-1), a.introduction.split("\n").slice(1).join("\n"));
      assert.include(message(-1), a.helper);

      fleet.reply(one, turn, "working");
      yield* settle;
      yield* fleet.start(two, first("Add sorting.", b));
      assert.isTrue(message(-1).startsWith("Add sorting.\n\n"));
      assert.include(message(-1), `<solla_initialization ref="${ref}">`);
      assert.notInclude(message(-1), FULL_INTRODUCTION);
      assert.notInclude(message(-1), FULL_HELPER);
      // Each chat keeps its own client: another chat's would act as that chat.
      assert.include(message(-1), `${b.command} list`);
      assert.notInclude(message(-1), a.command);
      assert.isBelow(message(-1).length, 1_500);
    }).pipe(Effect.scoped),
  );

  it.effect("sends it again until the agent has answered a chat that carried it", () =>
    Effect.gen(function* () {
      const [one, two] = [ThreadId.make("unread-1"), ThreadId.make("unread-2")];
      const [a, b] = [yield* attachments(one), yield* attachments(two)];
      const fleet = yield* makeFleet({ provider: "codex" });
      yield* fleet.start(one, first("Add paging.", a));
      yield* fleet.start(two, first("Add sorting.", b));
      assert.include(fleet.prompts.at(-1)!.raw, FULL_INTRODUCTION);
      assert.include(fleet.prompts.at(-1)!.raw, FULL_HELPER);
    }).pipe(Effect.scoped),
  );

  it.effect("sends it again after the conversation was compacted or its turn failed", () =>
    Effect.gen(function* () {
      const chats = ["lost-1", "lost-2", "lost-3"].map((name) => ThreadId.make(name));
      const fleet = yield* makeFleet({ provider: "codex" });
      const lose = [
        () => fleet.emitHost("thread.state.changed", { state: "compacted" }),
        () => fleet.emitHost("turn.completed", { state: "interrupted" }),
      ];
      for (const [n, chat] of chats.entries()) {
        const turn = yield* fleet.start(chat, first(`Do task ${n}.`, yield* attachments(chat)));
        assert.include(fleet.prompts.at(-1)!.raw, FULL_INTRODUCTION);
        fleet.reply(chat, turn, "working");
        yield* settle;
        lose[n]?.();
        yield* settle;
      }
    }).pipe(Effect.scoped),
  );

  it.effect("repeats a follow-up nowhere else in its prompt, and keeps earlier ones", () =>
    Effect.gen(function* () {
      const chat = ThreadId.make("follow-1");
      const parts = yield* attachments(chat);
      const fleet = yield* makeFleet({ provider: "codex" });
      const turn = yield* fleet.start(chat, first("Add paging.", parts));
      fleet.reply(chat, turn, "working");
      yield* settle;
      const steer = (text: string) =>
        fleet.adapter.sendTurn({ threadId: chat, input: `${text}\n\n${parts.helper}` });
      yield* steer("Keep the summary short.");
      assert.lengthOf(fleet.prompts.at(-1)!.raw.split("Keep the summary short."), 2);
      yield* steer("Never touch the lockfile.");

      const last = fleet.prompts.at(-1)!;
      assert.lengthOf(last.raw.split("Never touch the lockfile."), 2);
      const { activeContext } = JSON.parse(last.raw) as {
        activeContext: { originalIntent: string; latestSteering: unknown; constraints: unknown };
      };
      // Solla's own text is not part of what the chat asked for.
      assert.equal(activeContext.originalIntent, "Add paging.");
      assert.deepEqual(activeContext.latestSteering, ["Keep the summary short."]);
      assert.deepEqual(activeContext.constraints, ["Keep the summary short."]);
    }).pipe(Effect.scoped),
  );

  it.effect("carries it once in the prompt that resends messages after a usage limit", () =>
    Effect.gen(function* () {
      const chats = ["held-1", "held-2"].map((name) => ThreadId.make(name));
      const fleet = yield* makeFleet({ provider: "claudeAgent" });
      for (const chat of chats) {
        yield* fleet.start(chat, first(`Do ${chat}.`, yield* attachments(chat)));
      }
      const before = fleet.prompts.length;
      fleet.emitHost("account.rate-limits.updated", {
        rateLimits: {
          rate_limit_info: {
            status: "rejected",
            rateLimitType: "five_hour",
            resetsAt: (fleet.startedAt + 10 * MINUTE) / 1_000,
          },
        },
      });
      fleet.emitHost("turn.completed", {
        state: "failed",
        errorMessage: "You've hit your session limit · resets in 10 minutes",
      });
      yield* fleet.advance(11 * MINUTE, 5_000);
      assert.lengthOf(fleet.prompts, before + 1);
      const { raw } = fleet.prompts.at(-1)!;
      for (const chat of chats) assert.include(raw, `Do ${chat}.`);
      assert.lengthOf(raw.split(FULL_INTRODUCTION), 2);
      assert.lengthOf(raw.split(FULL_HELPER), 2);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a review's rules apart from an ordinary chat's", () =>
    Effect.gen(function* () {
      const [chat, review] = [ThreadId.make("plain-1"), ThreadId.make("vibe-review:item-1")];
      const [a, b] = [yield* attachments(chat), yield* attachments(review)];
      const held = new SharedRepeatedText();
      held.sent(chat, held.shorten(first("Build it.", a), a.tools).carries);
      held.confirm(chat);
      const { message } = held.shorten(first("Review it.", b), b.tools);
      assert.include(message, "You have access to this review thread's MCP tools");
      assert.include(message, FULL_INTRODUCTION);
    }).pipe(Effect.scoped),
  );

  it.effect("has a chat with other tools fetch its own list, and its equals reuse that", () =>
    Effect.gen(function* () {
      const vibe = { capabilities: new Set<McpCapability>(["collaboration", "vibe"]) };
      const plain = yield* attachments(ThreadId.make("tools-1"));
      const other = yield* attachments(ThreadId.make("tools-2"), vibe);
      const equal = yield* attachments(ThreadId.make("tools-3"), vibe);
      const held = new SharedRepeatedText();
      const send = (parts: typeof plain) => {
        const { message, carries } = held.shorten(first("Go.", parts), parts.tools);
        held.sent(parts.tools.threadId, carries);
        held.confirm(parts.tools.threadId);
        return message;
      };
      assert.include(send(plain), FULL_INTRODUCTION);
      const differs = send(other);
      assert.notInclude(differs, FULL_INTRODUCTION);
      assert.include(differs, "run `list` once on its client");
      const same = send(equal);
      assert.include(same, "reuse the list and schemas you fetched");
      // The way back when the provider dropped the full text without saying so.
      for (const text of [differs, same]) {
        assert.lengthOf(text.split("If you no longer have them, run `instructions`"), 2);
        assert.lengthOf(text.split("(if you no longer have them, run `instructions`)"), 2);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("finds the texts between tool mentions and the reviewer rules around them", () =>
    Effect.gen(function* () {
      const [one, two] = ["vibe-review:item-2", "vibe-review:item-3"].map((id) =>
        ThreadId.make(id),
      );
      const [a, b] = [yield* attachments(one!), yield* attachments(two!)];
      // The order turn dispatch puts them in, with and without a first-turn introduction.
      const mentions = "Tool references in this message:\n@vibe_board: Read the board.";
      const later = `Recheck @vibe_board.\n\n${mentions}\n\n${b.helper}\n\n${REVIEWER_POLICY}`;
      const held = new SharedRepeatedText();
      held.sent(one!, held.shorten(`${mentions}\n\n${first("", a).trim()}`, a.tools).carries);
      held.confirm(one!);

      const { message } = held.shorten(later, b.tools);
      assert.isTrue(message.startsWith(`Recheck @vibe_board.\n\n${mentions}\n\n[Solla host`));
      assert.isTrue(message.endsWith(`[/Solla host tools]\n\n${REVIEWER_POLICY}`));
      assert.include(message, `${b.command} list`);
      assert.notInclude(message, FULL_HELPER);
      const opening = held.shorten(first(`Review it.\n\n${mentions}`, b), b.tools).message;
      assert.isTrue(opening.startsWith(`Review it.\n\n${mentions}\n\n<solla_initialization ref=`));
      assert.notInclude(opening, FULL_INTRODUCTION);
    }).pipe(Effect.scoped),
  );

  it.effect("sends the full text again after a while, in case the provider dropped it", () =>
    Effect.gen(function* () {
      const chat = ThreadId.make("aged-1");
      const { helper, tools } = yield* attachments(chat);
      const held = new SharedRepeatedText();
      const full: number[] = [];
      for (let n = 0; n < REPEAT_FULL_TEXT_AFTER_MESSAGES * 2; n += 1) {
        const { message, carries } = held.shorten(`Step ${n}\n\n${helper}`, tools);
        if (message.includes(FULL_HELPER)) full.push(n);
        held.sent(chat, carries);
        held.confirm(chat);
      }
      assert.deepEqual(full, [0, REPEAT_FULL_TEXT_AFTER_MESSAGES + 1]);
    }).pipe(Effect.scoped),
  );

  it.effect("never touches text a person pasted", () =>
    Effect.gen(function* () {
      const [chat, other] = [ThreadId.make("paste-1"), ThreadId.make("paste-2")];
      const [a, b] = [yield* attachments(chat), yield* attachments(other)];
      const held = new SharedRepeatedText();
      held.sent(chat, held.shorten(first("Hi.", a), a.tools).carries);
      held.confirm(chat);
      const pasted = `Why does my log say this?\n\n${first("Hi.", a)}\n\nThanks.`;
      assert.equal(held.shorten(pasted, undefined).message, pasted);
      const { message } = held.shorten(`${pasted}\n\n${b.helper}`, b.tools);
      assert.isTrue(message.startsWith(pasted));
    }).pipe(Effect.scoped),
  );

  it.effect("shortens the Windows form without losing how to run it", () =>
    Effect.gen(function* () {
      const chat = ThreadId.make("windows-1");
      const { helper } = yield* attachments(chat, { platform: "win32", isElectron: false });
      const brief = briefMcpShellBridgeInstructions(helper);
      const listLine = helper.split("\n")[2]!;
      assert.include(brief?.text, listLine);
      assert.notInclude(brief?.rules, chat);
      const electron = helper.replaceAll(
        /^(.+ (?:list|describe .+|call .+))$/gmu,
        "$1 | Out-String",
      );
      assert.include(briefMcpShellBridgeInstructions(electron)?.text, `${listLine} | Out-String`);
      assert.isUndefined(briefMcpShellBridgeInstructions("[Solla host tools] client"));
    }).pipe(Effect.scoped),
  );
});
