import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ApprovalRequestId, ThreadId } from "@t3tools/contracts";
import { automaticAnswerText } from "@t3tools/shared/agentModeAnswer";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/unstable/process";

import { makeCodexSessionRuntime } from "./CodexSessionRuntime.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Codex on the other end of in-memory pipes: `ask` sends a request, `replies` holds the answers. */
const makeCodex = Effect.gen(function* () {
  const toSolla = yield* Queue.unbounded<Uint8Array>();
  const replies = yield* Queue.unbounded<string>();
  const handle = ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.never,
    isRunning: Effect.succeed(true),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.forEach((chunk: Uint8Array) => Queue.offer(replies, decoder.decode(chunk))),
    stdout: Stream.fromQueue(toSolla),
    stderr: Stream.never,
    all: Stream.never,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.never,
  });
  const runtime = yield* makeCodexSessionRuntime({
    threadId: ThreadId.make("thread-codex-question"),
    binaryPath: "codex",
    cwd: "/tmp/project",
    runtimeMode: "full-access",
  }).pipe(
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => Effect.succeed(handle)),
    ),
  );
  return {
    runtime,
    ask: (id: number, method: string, params: unknown) =>
      Queue.offer(toSolla, encoder.encode(`${JSON.stringify({ id, method, params })}\n`)),
    reply: Queue.take(replies).pipe(Effect.map((line) => JSON.parse(line) as unknown)),
  };
});

it.layer(NodeServices.layer)("Codex question replies", (it) => {
  it.effect("tells Codex which answers Agent mode gave, except in exact-match MCP forms", () =>
    Effect.gen(function* () {
      const { runtime, ask, reply } = yield* makeCodex;
      const respond = Effect.fnUntraced(function* (
        answers: Record<string, unknown>,
        automatic: boolean,
      ) {
        const requested = yield* runtime.events.pipe(
          Stream.filter((event) => event.method === "item/tool/requestUserInput"),
          Stream.runHead,
        );
        const requestId = Option.getOrThrow(requested).requestId;
        yield* runtime.respondToUserInput(ApprovalRequestId.make(String(requestId)), answers, {
          automatic,
        });
        const answered = yield* runtime.events.pipe(Stream.runHead);
        assert.deepInclude(Option.getOrThrow(answered), {
          method: "item/tool/requestUserInput/answered",
          payload: {
            answers: Object.fromEntries(
              Object.entries(answers).map(([key, value]) => [key, { answers: [value] }]),
            ),
          },
        });
      });

      const question = {
        threadId: "codex-thread",
        turnId: "turn-1",
        itemId: "item-1",
        isBlocking: true,
        questions: [
          {
            id: "target",
            header: "Target",
            question: "Which target?",
            options: [
              { label: "Staging (Recommended)", description: "Safe" },
              { label: "Production", description: "Live" },
            ],
          },
        ],
      };
      const label = "Staging (Recommended)";
      yield* ask(1, "item/tool/requestUserInput", question);
      yield* respond({ target: label }, false);
      assert.deepInclude(yield* reply, {
        id: 1,
        result: { answers: { target: { answers: [label] } } },
      });

      yield* ask(2, "item/tool/requestUserInput", question);
      yield* respond({ target: label }, true);
      assert.deepInclude(yield* reply, {
        id: 2,
        result: { answers: { target: { answers: [automaticAnswerText(label)] } } },
      });

      yield* ask(3, "mcpServer/elicitation/request", {
        threadId: "codex-thread",
        turnId: "turn-1",
        serverName: "forms",
        mode: "form",
        message: "Pick a target",
        requestedSchema: {
          type: "object",
          properties: { target: { type: "string", title: "Target", enum: ["Staging"] } },
          required: ["target"],
        },
      });
      yield* respond({ target: "Staging" }, true);
      assert.deepInclude(yield* reply, {
        id: 3,
        result: { action: "accept", content: { target: "Staging" } },
      });
    }).pipe(Effect.scoped),
  );
});
