import { expect, it } from "@effect/vitest";
import { type OrchestrationCommand, ThreadId, TurnId } from "@t3tools/contracts";
import { isPersonOnlyQuestionRequestId } from "@t3tools/shared/userQuestionPrompt";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import * as UserQuestionPrompt from "./prompt.ts";
import type { UserQuestionInput } from "./types.ts";

const threadId = ThreadId.make("thread-user-question");
const turnId = TurnId.make("turn-user-question");

const makeHarness = () => {
  const commands: OrchestrationCommand[] = [];
  const engineLayer = Layer.succeed(
    OrchestrationEngineService,
    OrchestrationEngineService.of({
      readEvents: () => Stream.empty,
      readThreadEvents: () => Stream.empty,
      dispatch: (command) =>
        Effect.sync(() => {
          commands.push(command);
        }).pipe(Effect.as({ sequence: commands.length })),
      streamDomainEvents: Stream.empty,
      latestSequence: Effect.succeed(0),
    }),
  );
  let seed = 0;
  const cryptoLayer = Layer.succeed(
    Crypto.Crypto,
    Crypto.make({
      randomBytes: (size) =>
        Uint8Array.from({ length: size }, () => {
          seed += 1;
          return seed % 256;
        }),
      digest: (_algorithm, data) => Effect.succeed(data),
    }),
  );
  const layer = UserQuestionPrompt.makeLayer().pipe(
    Layer.provideMerge(engineLayer),
    Layer.provideMerge(cryptoLayer),
  );
  return { commands, layer };
};

it.effect(
  "persists a durable question card (choices + free-text) and interrupts the active turn",
  () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const input: UserQuestionInput = {
        questions: [
          {
            question: "Which target should ship first?",
            options: [{ label: "macOS", description: "Apple Silicon build" }, { label: "Windows" }],
          },
          {
            header: "Release Note",
            question: "What release note should we include?",
          },
        ],
      };

      yield* Effect.gen(function* () {
        const prompt = yield* UserQuestionPrompt.UserQuestionPrompt;
        const outcome = yield* prompt.request(input, { threadId, turnId });
        expect(outcome.status).toBe("pending");
        expect(outcome.requestId).toMatch(/^user-question:/);

        const requested = harness.commands.find(
          (command): command is Extract<OrchestrationCommand, { type: "thread.activity.append" }> =>
            command.type === "thread.activity.append" &&
            command.activity.kind === "user-input.requested",
        );
        expect(requested).toBeDefined();
        if (requested === undefined) return;
        expect(requested.activity.turnId).toBeNull();
        expect(requested.activity.payload).toEqual({
          requestId: outcome.requestId,
          questions: [
            {
              id: "q1",
              header: "Question",
              question: "Which target should ship first?",
              options: [
                { label: "macOS", description: "Apple Silicon build" },
                { label: "Windows", description: "Windows" },
              ],
              multiSelect: false,
            },
            {
              id: "q2",
              header: "Release Note",
              question: "What release note should we include?",
              options: [],
              multiSelect: false,
            },
          ],
        });

        const interrupt = harness.commands.find(
          (command): command is Extract<OrchestrationCommand, { type: "thread.turn.interrupt" }> =>
            command.type === "thread.turn.interrupt",
        );
        expect(interrupt).toMatchObject({ threadId, turnId });
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("marks a person-only card, and never lets an ordinary one stand in for it", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    const activities: Array<{ kind: string; payload: unknown }> = [];
    const send = (personOnly: boolean) =>
      Effect.gen(function* () {
        const prompt = yield* UserQuestionPrompt.UserQuestionPrompt;
        const sent = harness.commands.length;
        const outcome = yield* prompt.request(
          { questions: [{ question: "Delete the old backups?" }], personOnly },
          { threadId, turnId: null, history: Effect.sync(() => activities) },
        );
        const raised = harness.commands[sent];
        if (raised?.type === "thread.activity.append") activities.push(raised.activity);
        return outcome.requestId;
      }).pipe(Effect.provide(harness.layer));

    const ordinary = yield* send(false);
    expect(isPersonOnlyQuestionRequestId(ordinary)).toBe(false);
    const personOnly = yield* send(true);
    expect(isPersonOnlyQuestionRequestId(personOnly)).toBe(true);
    // Asking the same thing again still finds the card that already waits.
    expect(yield* send(true)).toBe(personOnly);
  }),
);

for (const answer of ["Table", "Cancel"]) {
  it.effect(
    `coalesces a pending card and preserves the scoped ${answer} decision after restart`,
    () =>
      Effect.gen(function* () {
        const harness = makeHarness();
        const input = {
          decisionScope: { target: "candidate A", revision: "abc123" },
          questions: [
            {
              question: "Which report format?",
              options: [{ label: "Table" }, { label: "Cancel" }],
            },
          ],
        };
        const activities: Array<{ kind: string; payload: unknown }> = [];
        const scope = {
          threadId: ThreadId.make("vibe-item:sample:builder"),
          turnId,
          history: Effect.sync(() => activities),
        };
        const send = (card: UserQuestionInput) =>
          Effect.gen(function* () {
            const prompt = yield* UserQuestionPrompt.UserQuestionPrompt;
            return yield* prompt.request(card, scope);
          }).pipe(Effect.provide(harness.layer));
        const first = yield* send(input);
        const append = harness.commands[0];
        if (append?.type !== "thread.activity.append") throw new Error("missing request");
        activities.push(append.activity);
        expect(yield* send(input)).toEqual(first);
        expect(harness.commands).toHaveLength(2);
        activities.push({
          kind: "user-input.resolved",
          payload: { requestId: first.requestId, answers: { q1: answer } },
        });
        expect(yield* send(input)).toMatchObject({
          status: "answered",
          requestId: first.requestId,
          message: expect.stringContaining(answer === "Cancel" ? "Do not proceed" : "Table"),
        });
        expect(harness.commands).toHaveLength(2);
        for (const change of [{ target: "candidate B" }, { revision: "abc124" }]) {
          expect(
            (yield* send({ ...input, decisionScope: { ...input.decisionScope, ...change } }))
              .status,
          ).toBe("pending");
        }
        expect((yield* send({ ...input, questions: [{ question: "Which color?" }] })).status).toBe(
          "pending",
        );
      }),
  );
}
