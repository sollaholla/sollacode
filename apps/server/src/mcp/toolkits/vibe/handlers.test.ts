import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  VibeInvalidRequestError,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { VibeBoards, type VibeBoardsShape } from "../../../vibe/VibeBoards.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  handleVibeReportProgress,
  handleVibeSubmitReview,
  handleVibeSubmitWork,
} from "./handlers.ts";

const threadId = ThreadId.make("vibe-item:item-1:abcd");

interface Calls {
  readonly progress: Array<{ readonly threadId: string; readonly text: string }>;
  readonly submitted: Array<{ readonly threadId: string; readonly summary: string }>;
  wakes: number;
}

const run = <A, E>(
  effect: Effect.Effect<A, E, McpInvocationContext.McpInvocationContext | VibeBoards>,
  options: {
    readonly capabilities: ReadonlyArray<McpInvocationContext.McpCapability>;
    readonly calls: Calls;
    readonly reviewError?: VibeInvalidRequestError;
  },
) =>
  effect.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env-test"),
          threadId,
          providerSessionId: "session-test",
          providerInstanceId: ProviderInstanceId.make("mock-provider"),
          capabilities: new Set(options.capabilities),
          issuedAt: 1_700_000_000_000,
        }),
        Layer.mock(VibeBoards)({
          store: {} as VibeBoardsShape["store"],
          git: {} as VibeBoardsShape["git"],
          wake: Effect.sync(() => {
            options.calls.wakes += 1;
          }),
          reportProgress: (input) =>
            Effect.sync(() => {
              options.calls.progress.push(input);
            }),
          submitWork: (input) =>
            Effect.sync(() => {
              options.calls.submitted.push(input);
            }),
          submitReview: () =>
            options.reviewError ? Effect.fail(options.reviewError) : Effect.void,
        }),
      ),
    ),
  );

const newCalls = (): Calls => ({ progress: [], submitted: [], wakes: 0 });

it.effect("acts as the calling chat and wakes the loop on a hand-in", () =>
  Effect.gen(function* () {
    const calls = newCalls();
    yield* run(handleVibeReportProgress({ note: "Wrote the page." }), {
      capabilities: ["vibe"],
      calls,
    });
    const result = yield* run(handleVibeSubmitWork({ summary: "Done and tested." }), {
      capabilities: ["vibe"],
      calls,
    });
    assert.deepStrictEqual(calls.progress, [{ threadId, text: "Wrote the page." }]);
    assert.deepStrictEqual(calls.submitted, [{ threadId, summary: "Done and tested." }]);
    assert.strictEqual(calls.wakes, 1);
    assert.strictEqual(result.status, "recorded");
  }),
);

it.effect("refuses chats that are not running a Vibe item", () =>
  Effect.gen(function* () {
    const calls = newCalls();
    const error = yield* run(handleVibeSubmitWork({ summary: "Sneaky." }), {
      capabilities: ["collaboration", "history"],
      calls,
    }).pipe(Effect.flip);
    assert.strictEqual(error._tag, "VibeToolError");
    assert.strictEqual(calls.submitted.length, 0);
  }),
);

it.effect("passes the board's refusal back to the agent in plain words", () =>
  Effect.gen(function* () {
    const error = yield* run(
      handleVibeSubmitReview({
        grades: [{ discipline: "Programming", grade: "A", findings: "" }],
        summary: "Good.",
      }),
      {
        capabilities: ["vibe"],
        calls: newCalls(),
        reviewError: new VibeInvalidRequestError({
          detail: "Grades for this review were already submitted; a review is submitted once.",
        }),
      },
    ).pipe(Effect.flip);
    assert.strictEqual(error._tag, "VibeToolError");
    assert.include(error.message, "already submitted");
  }),
);
