import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  TextGenerationError,
  ThreadId,
  type ModelSelection,
} from "@t3tools/contracts";
import { Deferred, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { describe } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ProviderInstanceRegistry } from "../provider/Services/ProviderInstanceRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  type FollowUpSuggestionGenerationInput,
  TextGeneration,
} from "../textGeneration/TextGeneration.ts";
import {
  formatFollowUpConversation,
  makeFollowUpSuggestions,
  resolveFollowUpModelCandidates,
} from "./FollowUpSuggestions.ts";

const chat = ThreadId.make("thread-garden");
const encodeJson = Schema.encodeSync(Schema.UnknownFromJsonString);

interface MockProviderEntry {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly enabled?: boolean;
  readonly textGeneration?: boolean;
}

const DEFAULT_INSTANCES: ReadonlyArray<MockProviderEntry> = [
  {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driverKind: ProviderDriverKind.make("claudeAgent"),
  },
  {
    instanceId: ProviderInstanceId.make("codex"),
    driverKind: ProviderDriverKind.make("codex"),
  },
  {
    instanceId: ProviderInstanceId.make("antigravity"),
    driverKind: ProviderDriverKind.make("antigravity"),
  },
  {
    instanceId: ProviderInstanceId.make("antigravity-work"),
    driverKind: ProviderDriverKind.make("antigravity"),
  },
  {
    instanceId: ProviderInstanceId.make("muse"),
    driverKind: ProviderDriverKind.make("muse"),
    textGeneration: false,
  },
];

const fixture = (
  generate: (
    input: FollowUpSuggestionGenerationInput,
  ) => Effect.Effect<string, TextGenerationError>,
  options: {
    readonly utility?: ModelSelection;
    readonly instances?: ReadonlyArray<MockProviderEntry>;
  } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const calls: FollowUpSuggestionGenerationInput[] = [];
    const entries = options.instances ?? DEFAULT_INSTANCES;
    const byId = new Map(
      entries.map((entry) => [
        entry.instanceId,
        {
          instanceId: entry.instanceId,
          driverKind: entry.driverKind,
          enabled: entry.enabled ?? true,
          adapter: {
            capabilities: { textGeneration: entry.textGeneration ?? true },
          },
        },
      ]),
    );
    const thread = (
      id: string,
      threadOptions: {
        latestTurn?: string;
        approvals?: number;
        userAt?: string;
        mode?: string;
        work?: string;
        modelSelection?: ModelSelection;
      } = {},
    ) =>
      sql`INSERT INTO projection_threads (thread_id, project_id, title, latest_turn_id, created_at,
          updated_at, runtime_mode, interaction_mode, pending_approval_count, latest_user_message_at,
          pending_work_state, model_selection_json)
        VALUES (${id}, 'p', ${id}, ${threadOptions.latestTurn ?? null}, '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z', 'full-access', ${threadOptions.mode ?? "default"},
          ${threadOptions.approvals ?? 0}, ${threadOptions.userAt ?? null},
          ${threadOptions.work ?? null},
          ${threadOptions.modelSelection ? encodeJson(threadOptions.modelSelection) : null})`;
    const turn = (threadId: string, turnId: string, state: string) =>
      sql`INSERT INTO projection_turns (thread_id, turn_id, state, requested_at, checkpoint_files_json)
        VALUES (${threadId}, ${turnId}, ${state}, '2026-01-01T00:00:00.000Z', '[]')`;
    const message = (
      id: string,
      threadId: string,
      role: string,
      text: string,
      at: string,
      extra: { origin?: string; sender?: [string, string]; streaming?: boolean } = {},
    ) =>
      sql`INSERT INTO projection_thread_messages (message_id, thread_id, role, text, is_streaming,
          created_at, updated_at, input_origin, sender_thread_id, sender_thread_title)
        VALUES (${id}, ${threadId}, ${role}, ${text}, ${extra.streaming ? 1 : 0}, ${at}, ${at},
          ${extra.origin ?? null}, ${extra.sender?.[0] ?? null}, ${extra.sender?.[1] ?? null})`;

    const utility = options.utility ?? {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-haiku-4-5",
    };

    const layers = Layer.mergeAll(
      Layer.mock(TextGeneration)({
        generateFollowUpSuggestion: (input) =>
          Effect.suspend(() => {
            calls.push(input);
            return generate(input).pipe(Effect.map((suggestion) => ({ suggestion })));
          }),
      }),
      Layer.mock(ProviderInstanceRegistry)({
        getInstance: (id) => Effect.succeed(byId.get(id) as never),
      }),
      Layer.mock(ServerSettingsService)({
        getSettings: Effect.succeed({
          textGenerationModelSelection: utility,
        } as never),
      }),
      ServerConfig.layerTest(process.cwd(), { prefix: "t3code-follow-up-test-" }),
    ).pipe(Layer.provideMerge(NodeServices.layer));
    const service = yield* makeFollowUpSuggestions.pipe(Effect.provide(layers));
    return { service, calls, thread, turn, message };
  });

const scenario = <E, R>(
  generate: (
    input: FollowUpSuggestionGenerationInput,
  ) => Effect.Effect<string, TextGenerationError>,
  run: (value: Effect.Success<ReturnType<typeof fixture>>) => Effect.Effect<void, E, R>,
  options?: {
    readonly utility?: ModelSelection;
    readonly instances?: ReadonlyArray<MockProviderEntry>;
  },
) =>
  Effect.flatMap(fixture(generate, options), run).pipe(
    Effect.provide(SqlitePersistenceMemory),
    Effect.scoped,
  );

describe("follow-up suggestions", () => {
  it.effect("drafts a reply to a finished agent message in the person's own words", () =>
    scenario(
      () => Effect.succeed("Looks good, please ship it"),
      ({ service, calls, thread, message }) =>
        Effect.gen(function* () {
          yield* thread(chat);
          yield* message(
            "m1",
            chat,
            "user",
            "Please fix the  login\nbutton",
            "2026-01-01T00:01:00Z",
          );
          yield* message("m2", chat, "user", "Continue.", "2026-01-01T00:02:00Z", {
            origin: "agent-loop",
          });
          yield* message(
            "m3",
            chat,
            "user",
            "From the Ops chat: check logs",
            "2026-01-01T00:03:00Z",
            {
              sender: ["thread-ops", "Ops"],
            },
          );
          yield* message("m4", chat, "user", "x".repeat(900), "2026-01-01T00:04:00Z");
          yield* message("m5", chat, "user", "/compact", "2026-01-01T00:05:00Z");
          yield* message(
            "m6",
            chat,
            "assistant",
            "Fixed. Should I ship it?",
            "2026-01-01T00:06:00Z",
          );

          const result = yield* service.suggest(chat);
          assert.deepStrictEqual(result, {
            messageId: "m6" as never,
            suggestion: "Looks good, please ship it",
          });
          assert.strictEqual(calls.length, 1);
          assert.deepStrictEqual(calls[0]?.voiceSamples, ["Please fix the login button"]);
          assert.strictEqual(calls[0]?.modelSelection.model, "claude-haiku-4-5");
          const conversation = calls[0]?.conversation ?? "";
          assert.include(conversation, 'Message from "Ops": Check logs');
          assert.notInclude(conversation, "Continue.");
          assert.isTrue(conversation.endsWith("Agent: Fixed. Should I ship it?"));
        }),
    ),
  );

  it.effect("stays quiet while the chat is not waiting on the person", () =>
    scenario(
      () => Effect.succeed("unused"),
      ({ service, calls, thread, turn, message }) =>
        Effect.gen(function* () {
          yield* thread("asked-last");
          yield* message("a1", "asked-last", "user", "Run it", "2026-01-01T00:01:00Z");
          yield* thread("streaming");
          yield* message("s1", "streaming", "assistant", "Working", "2026-01-01T00:01:00Z", {
            streaming: true,
          });
          yield* thread("approval", { approvals: 1 });
          yield* message("p1", "approval", "assistant", "May I?", "2026-01-01T00:01:00Z");
          yield* thread("running", { latestTurn: "turn-1" });
          yield* turn("running", "turn-1", "running");
          yield* message("r1", "running", "assistant", "Step one done", "2026-01-01T00:01:00Z");
          yield* thread("queued", { work: "queued" });
          yield* message("q1", "queued", "assistant", "Done for now", "2026-01-01T00:01:00Z");
          yield* thread("looping", { mode: "agent" });
          yield* message("l1", "looping", "assistant", "Step two done", "2026-01-01T00:01:00Z");

          for (const id of [
            "asked-last",
            "streaming",
            "approval",
            "running",
            "queued",
            "looping",
            "missing",
          ]) {
            assert.deepStrictEqual(yield* service.suggest(ThreadId.make(id)), {
              messageId: null,
              suggestion: null,
            });
          }
          assert.strictEqual(calls.length, 0);
        }),
    ),
  );

  it.effect("drafts after Agent mode stops, without showing the model its signoff", () =>
    scenario(
      () => Effect.succeed("Thanks, merge it"),
      ({ service, calls, thread, message }) =>
        Effect.gen(function* () {
          yield* thread("stopped", { mode: "agent" });
          yield* message(
            "s1",
            "stopped",
            "assistant",
            "All done.\n\nAGENT_STOP",
            "2026-01-01T00:01:00Z",
          );
          const result = yield* service.suggest(ThreadId.make("stopped"));
          assert.strictEqual(result.suggestion, "Thanks, merge it");
          assert.isTrue(calls[0]?.conversation.endsWith("Agent: All done."));
        }),
    ),
  );

  it.effect("drafts once per reply, shared by everyone asking", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      yield* scenario(
        () => Deferred.await(gate).pipe(Effect.as("Thanks!")),
        ({ service, calls, thread, message }) =>
          Effect.gen(function* () {
            yield* thread(chat);
            yield* message("m1", chat, "assistant", "Done.", "2026-01-01T00:01:00Z");
            const both = yield* Effect.all(
              [
                service.suggest(chat),
                service.suggest(chat),
                Deferred.succeed(gate, undefined).pipe(Effect.as(null)),
              ],
              { concurrency: "unbounded" },
            );
            assert.strictEqual(both[0].suggestion, "Thanks!");
            assert.strictEqual(both[1].suggestion, "Thanks!");
            assert.strictEqual((yield* service.suggest(chat)).suggestion, "Thanks!");
            assert.strictEqual(calls.length, 1);

            yield* message(
              "m2",
              chat,
              "assistant",
              "Also updated the docs.",
              "2026-01-01T00:02:00Z",
            );
            assert.strictEqual((yield* service.suggest(chat)).messageId, "m2" as never);
            assert.strictEqual(calls.length, 2);
          }),
      );
    }),
  );

  it.effect("settles a failed or empty draft as no suggestion and does not retry it", () =>
    scenario(
      (input) =>
        input.conversation.includes("broken")
          ? Effect.die(
              new TextGenerationError({ operation: "generateFollowUpSuggestion", detail: "boom" }),
            )
          : Effect.succeed(""),
      ({ service, calls, thread, message }) =>
        Effect.gen(function* () {
          yield* thread("broken");
          yield* message("b1", "broken", "assistant", "This is broken", "2026-01-01T00:01:00Z");
          yield* thread("empty");
          yield* message("e1", "empty", "assistant", "All done", "2026-01-01T00:01:00Z");
          for (let round = 0; round < 2; round += 1) {
            assert.deepStrictEqual(yield* service.suggest(ThreadId.make("broken")), {
              messageId: "b1" as never,
              suggestion: null,
            });
            assert.deepStrictEqual(yield* service.suggest(ThreadId.make("empty")), {
              messageId: "e1" as never,
              suggestion: null,
            });
          }
          assert.strictEqual(calls.length, 2);
        }),
    ),
  );

  it.effect("borrows the person's voice from their other recent chats when this one is new", () =>
    scenario(
      () => Effect.succeed("ok"),
      ({ service, calls, thread, message }) =>
        Effect.gen(function* () {
          yield* thread(chat);
          yield* message(
            "m1",
            chat,
            "assistant",
            "Hello, what should I build?",
            "2026-01-01T00:01:00Z",
          );
          yield* thread("older", { userAt: "2025-12-01T00:00:00Z" });
          yield* message("o1", "older", "user", "pls make it faster", "2025-12-01T00:00:00Z");
          yield* thread("newer", { userAt: "2025-12-31T00:00:00Z" });
          yield* message("n1", "newer", "user", "nice, ship it", "2025-12-31T00:00:00Z");
          yield* service.suggest(chat);
          assert.deepStrictEqual(calls[0]?.voiceSamples, ["nice, ship it", "pls make it faster"]);
        }),
    ),
  );

  it.effect(
    "drafts follow-ups for a Gemini (Antigravity) chat using gemini-3.8-flash-low on its own instance",
    () =>
      scenario(
        () => Effect.succeed("Ship it"),
        ({ service, calls, thread, message }) =>
          Effect.gen(function* () {
            yield* thread("gemini-chat", {
              modelSelection: {
                instanceId: ProviderInstanceId.make("antigravity"),
                model: "gemini-3.8-pro-high",
              },
            });
            yield* message(
              "g1",
              "gemini-chat",
              "assistant",
              "All tests pass. Should I ship?",
              "2026-01-01T00:01:00Z",
            );
            const result = yield* service.suggest(ThreadId.make("gemini-chat"));
            assert.strictEqual(result.suggestion, "Ship it");
            assert.strictEqual(calls.length, 1);
            assert.deepStrictEqual(calls[0]?.modelSelection, {
              instanceId: ProviderInstanceId.make("antigravity"),
              model: "gemini-3.8-flash-low",
            });
          }),
        {
          utility: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-luna" },
        },
      ),
  );

  it.effect("falls back once to the Utility AI model when the chat provider fails", () =>
    scenario(
      (input) =>
        input.modelSelection.instanceId === ProviderInstanceId.make("antigravity")
          ? Effect.fail(
              new TextGenerationError({
                operation: "generateFollowUpSuggestion",
                detail: "quota exhausted",
              }),
            )
          : Effect.succeed("Try again later"),
      ({ service, calls, thread, message }) =>
        Effect.gen(function* () {
          yield* thread("gemini-fallback", {
            modelSelection: {
              instanceId: ProviderInstanceId.make("antigravity"),
              model: "gemini-3.8-pro-high",
            },
          });
          yield* message(
            "gf1",
            "gemini-fallback",
            "assistant",
            "Build failed on step 2.",
            "2026-01-01T00:01:00Z",
          );
          const result = yield* service.suggest(ThreadId.make("gemini-fallback"));
          assert.strictEqual(result.suggestion, "Try again later");
          assert.deepStrictEqual(
            calls.map((call) => call.modelSelection),
            [
              { instanceId: ProviderInstanceId.make("antigravity"), model: "gemini-3.8-flash-low" },
              { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-haiku-4-5" },
            ],
          );
        }),
    ),
  );
});

describe("resolveFollowUpModelCandidates", () => {
  const utility = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.6-luna",
  };

  it("prefers the chat provider's fast model and keeps Utility AI as fallback", () => {
    assert.deepStrictEqual(
      resolveFollowUpModelCandidates({
        chatInstance: {
          instanceId: ProviderInstanceId.make("antigravity"),
          driverKind: ProviderDriverKind.make("antigravity"),
          enabled: true,
          supportsTextGeneration: true,
        },
        utility,
        utilityAvailable: true,
      }),
      [
        { instanceId: ProviderInstanceId.make("antigravity"), model: "gemini-3.8-flash-low" },
        utility,
      ],
    );
  });

  it("honors the explicit Utility AI model when it targets the same provider instance", () => {
    const customGemini = {
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-3.8-flash-medium",
    };
    assert.deepStrictEqual(
      resolveFollowUpModelCandidates({
        chatInstance: {
          instanceId: ProviderInstanceId.make("antigravity"),
          driverKind: ProviderDriverKind.make("antigravity"),
          enabled: true,
          supportsTextGeneration: true,
        },
        utility: customGemini,
        utilityAvailable: true,
      }),
      [customGemini],
    );
  });

  it("falls back directly to Utility AI when the chat provider lacks textGeneration support", () => {
    assert.deepStrictEqual(
      resolveFollowUpModelCandidates({
        chatInstance: {
          instanceId: ProviderInstanceId.make("muse"),
          driverKind: ProviderDriverKind.make("muse"),
          enabled: true,
          supportsTextGeneration: false,
        },
        utility,
        utilityAvailable: true,
      }),
      [utility],
    );
  });

  it("uses Utility AI directly for OpenCode and Cursor chats rather than frontier defaults", () => {
    for (const driver of ["opencode", "cursor"] as const) {
      assert.deepStrictEqual(
        resolveFollowUpModelCandidates({
          chatInstance: {
            instanceId: ProviderInstanceId.make(driver),
            driverKind: ProviderDriverKind.make(driver),
            enabled: true,
            supportsTextGeneration: true,
          },
          utility,
          utilityAvailable: true,
        }),
        [utility],
      );
    }
  });

  it("keeps multi-instance Antigravity chats isolated to their own account instance", () => {
    const personalGeminiUtility = {
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-3.8-flash-medium",
    };
    assert.deepStrictEqual(
      resolveFollowUpModelCandidates({
        chatInstance: {
          instanceId: ProviderInstanceId.make("antigravity-work"),
          driverKind: ProviderDriverKind.make("antigravity"),
          enabled: true,
          supportsTextGeneration: true,
        },
        utility: personalGeminiUtility,
        utilityAvailable: true,
      }),
      [
        {
          instanceId: ProviderInstanceId.make("antigravity-work"),
          model: "gemini-3.8-flash-low",
        },
        personalGeminiUtility,
      ],
    );
  });

  it("returns no candidates when both chat provider and Utility AI are disabled or unavailable", () => {
    assert.deepStrictEqual(
      resolveFollowUpModelCandidates({
        chatInstance: {
          instanceId: ProviderInstanceId.make("antigravity"),
          driverKind: ProviderDriverKind.make("antigravity"),
          enabled: false,
          supportsTextGeneration: true,
        },
        utility,
        utilityAvailable: true,
      }),
      [utility],
    );
    assert.deepStrictEqual(
      resolveFollowUpModelCandidates({
        chatInstance: {
          instanceId: ProviderInstanceId.make("muse"),
          driverKind: ProviderDriverKind.make("muse"),
          enabled: true,
          supportsTextGeneration: false,
        },
        utility,
        utilityAvailable: false,
      }),
      [],
    );
  });
});

describe("formatFollowUpConversation", () => {
  it("keeps the start and end of a long latest reply", () => {
    const reply = `${"a".repeat(1_500)} middle ${"b".repeat(2_500)}?`;
    const text = formatFollowUpConversation([
      {
        messageId: "m1",
        role: "assistant",
        text: reply,
        isStreaming: 0,
        inputOrigin: null,
        senderThreadId: null,
        senderThreadTitle: null,
        delegationId: null,
      },
    ]);
    assert.isTrue(text.startsWith("Agent: aaa"));
    assert.isTrue(text.endsWith("b?"));
    assert.notInclude(text, "middle");
  });
});
