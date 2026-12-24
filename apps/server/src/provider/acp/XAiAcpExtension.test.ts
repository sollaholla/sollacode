// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { AGENT_FALLBACK_ANSWER, automaticAnswerText } from "@t3tools/shared/agentModeAnswer";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/schema";
import { describe, expect } from "vite-plus/test";

import {
  extractXAiAskUserQuestions,
  makeXAiAskUserQuestionCancelledResponse,
  makeXAiAskUserQuestionResponse,
  makeXAiPromptCompletionRuntime,
  xAiQueueInterjectPayloads,
  XAiAskUserQuestionRequest,
} from "./XAiAcpExtension.ts";
import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";

const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const mockAgentPath = NodePath.join(__dirname, "../../../scripts/acp-mock-agent.ts");

const makePromptCompletionRuntime = (env: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const runtime = yield* AcpSessionRuntime.make({
      spawn: {
        command: process.execPath,
        args: [mockAgentPath],
        env,
      },
      cwd: process.cwd(),
      clientInfo: { name: "t3-test", version: "0.0.0" },
      authMethodId: "test",
    });
    return yield* makeXAiPromptCompletionRuntime(runtime);
  });

const fakeSessionId = "fake-session";

/**
 * The completion wrapper over an in-memory ACP runtime, so a test decides when
 * each notification arrives. Prompt requests hang until `respond` answers them
 * in the order they were sent.
 */
const makeFakePromptCompletionRuntime = Effect.gen(function* () {
  type SessionUpdateHandler = Parameters<
    AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]
  >[0];
  const sessionUpdateHandlers: SessionUpdateHandler[] = [];
  const requests: Deferred.Deferred<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>[] =
    [];
  let completePrompt: (params: unknown) => Effect.Effect<void, EffectAcpErrors.AcpError> = () =>
    Effect.die("The completion handler was never registered.");

  const base = yield* AcpSessionRuntime.AcpSessionRuntime.pipe(
    Effect.provide(
      Layer.mock(AcpSessionRuntime.AcpSessionRuntime)({
        handleSessionUpdate: (handler) =>
          Effect.sync(() => {
            sessionUpdateHandlers.push(handler);
          }),
        handleExtNotification: (_method, payload, handler) =>
          Effect.sync(() => {
            completePrompt = (params) =>
              Schema.decodeUnknownEffect(payload)(params).pipe(
                Effect.orDie,
                Effect.flatMap(handler),
              );
          }),
        start: () =>
          Effect.succeed({
            sessionId: fakeSessionId,
            initializeResult: { protocolVersion: 1 },
            sessionSetupResult: { sessionId: fakeSessionId },
            modelConfigId: undefined,
          }),
        prompt: () =>
          Deferred.make<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>().pipe(
            Effect.tap((request) => Effect.sync(() => requests.push(request))),
            Effect.flatMap(Deferred.await),
          ),
        cancel: Effect.void,
      }),
    ),
  );
  const runtime = yield* makeXAiPromptCompletionRuntime(base);
  yield* runtime.start();

  return {
    runtime,
    prompt: (messageId: string) =>
      runtime
        .prompt({ messageId, prompt: [{ type: "text", text: messageId }] })
        .pipe(Effect.forkChild({ startImmediately: true })),
    respond: (index: number) =>
      Effect.suspend(() => Deferred.succeed(requests[index]!, { stopReason: "end_turn" })),
    complete: (params?: {
      readonly promptId?: string;
      readonly stopReason?: string;
      readonly agentResult?: string;
    }) => completePrompt({ sessionId: fakeSessionId, stopReason: "end_turn", ...params }),
    update: (sessionId = fakeSessionId) =>
      Effect.forEach(
        sessionUpdateHandlers,
        (handler) =>
          handler({
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "late" },
            },
          }),
        { discard: true },
      ),
  };
});

const decodeXAiAskUserQuestionRequest = Schema.decodeUnknownSync(XAiAskUserQuestionRequest);

describe("XAiAcpExtension", () => {
  it("builds every native queue interjection oldest first", () => {
    expect(
      xAiQueueInterjectPayloads("session-1", [
        { id: "oldest", version: 0 },
        { id: "middle", version: 3 },
        { id: "newest", version: 1 },
      ]),
    ).toEqual([
      { sessionId: "session-1", id: "oldest", expectedVersion: 0 },
      { sessionId: "session-1", id: "middle", expectedVersion: 3 },
      { sessionId: "session-1", id: "newest", expectedVersion: 1 },
    ]);
  });

  it("extracts questions from the real xAI ask_user_question payload shape", () => {
    const questions = extractXAiAskUserQuestions({
      sessionId: "session-1",
      toolCallId: "tool-call-1",
      mode: "default",
      questions: [
        {
          id: "scope",
          question: "Which scope should Grok use?",
          options: [
            { label: "Workspace", description: "Use the current workspace" },
            { label: "Session", description: "Only use this session" },
          ],
        },
      ],
    });

    expect(questions).toEqual([
      {
        id: "scope",
        header: "Question",
        question: "Which scope should Grok use?",
        multiSelect: false,
        options: [
          { label: "Workspace", description: "Use the current workspace" },
          { label: "Session", description: "Only use this session" },
        ],
      },
    ]);
  });

  it("extracts questions from wrapped _x.ai extension payloads", () => {
    const payload = {
      method: "_x.ai/ask_user_question",
      params: {
        sessionId: "session-1",
        toolCallId: "tool-call-1",
        mode: "plan",
        questions: [
          {
            question: "Which changes should be included?",
            multiSelect: true,
            options: [{ label: "Tests" }, { label: "Docs" }],
          },
        ],
      },
    };
    const decoded = decodeXAiAskUserQuestionRequest(payload);
    const questions = extractXAiAskUserQuestions(decoded);

    expect(questions).toEqual([
      {
        id: "Which changes should be included?",
        header: "Question",
        question: "Which changes should be included?",
        multiSelect: true,
        options: [
          { label: "Tests", description: "Tests" },
          { label: "Docs", description: "Docs" },
        ],
      },
    ]);
  });

  it("treats nullable multiSelect from Grok as single-select", () => {
    const questions = extractXAiAskUserQuestions({
      sessionId: "session-1",
      toolCallId: "tool-call-1",
      mode: "default",
      questions: [
        {
          question: "Which label should Grok use?",
          multiSelect: null,
          options: [
            { label: "Alpha", description: "Use the Alpha label" },
            { label: "Beta", description: "Use the Beta label" },
            { label: "Other", description: "Use the Other label" },
          ],
        },
      ],
    });

    expect(questions).toEqual([
      {
        id: "Which label should Grok use?",
        header: "Question",
        question: "Which label should Grok use?",
        multiSelect: false,
        options: [
          { label: "Alpha", description: "Use the Alpha label" },
          { label: "Beta", description: "Use the Beta label" },
          { label: "Other", description: "Use the Other label" },
        ],
      },
    ]);
  });

  it("maps UI question ids back to xAI question text in accepted responses", () => {
    const response = makeXAiAskUserQuestionResponse(
      {
        sessionId: "session-1",
        toolCallId: "tool-call-1",
        mode: "default",
        questions: [
          {
            id: "scope",
            question: "Which scope should Grok use?",
            options: [
              { label: "workspace", description: "Use the current workspace" },
              { label: "session", description: "Only use this session" },
            ],
          },
        ],
      },
      { scope: "workspace" },
    );

    expect(response).toEqual({
      outcome: "accepted",
      answers: {
        "Which scope should Grok use?": ["workspace"],
      },
    });
  });

  it("keeps the option Agent mode chose and says in its note that nobody answered", () => {
    const request = {
      sessionId: "session-1",
      toolCallId: "tool-call-1",
      mode: "default" as const,
      questions: [
        {
          id: "scope",
          question: "Which scope should Grok use?",
          options: [{ label: "workspace", description: "Use the current workspace" }],
        },
      ],
    };
    const automatic = (answer: string) =>
      makeXAiAskUserQuestionResponse(request, { scope: answer }, { automatic: true });

    expect(automatic("workspace")).toEqual({
      outcome: "accepted",
      answers: { "Which scope should Grok use?": ["workspace"] },
      annotations: {
        "Which scope should Grok use?": { notes: automaticAnswerText("workspace") },
      },
    });
    expect(automatic(AGENT_FALLBACK_ANSWER)).toEqual({
      outcome: "accepted",
      answers: { "Which scope should Grok use?": ["Other"] },
      annotations: {
        "Which scope should Grok use?": { notes: automaticAnswerText(AGENT_FALLBACK_ANSWER) },
      },
    });
  });

  it("orders accepted answers by the original xAI question order", () => {
    const response = makeXAiAskUserQuestionResponse(
      {
        sessionId: "session-1",
        toolCallId: "tool-call-1",
        mode: "default",
        questions: [
          {
            id: "first",
            question: "First question?",
            options: [{ label: "A", description: "A" }],
          },
          {
            id: "second",
            question: "Second question?",
            options: [{ label: "B", description: "B" }],
          },
        ],
      },
      {
        second: "B",
        first: "A",
      },
    );

    expect(Object.keys(response.answers)).toEqual(["First question?", "Second question?"]);
    expect(response).toMatchObject({
      outcome: "accepted",
      answers: {
        "First question?": ["A"],
        "Second question?": ["B"],
      },
    });
  });

  it("encodes typed custom answers as xAI Other annotations", () => {
    const response = makeXAiAskUserQuestionResponse(
      {
        method: "x.ai/ask_user_question",
        params: {
          sessionId: "session-1",
          toolCallId: "tool-call-1",
          mode: "default",
          questions: [
            {
              question: "Which ice cream flavor?",
              options: [
                { label: "vanilla", description: "Vanilla flavor" },
                { label: "chocolate", description: "Chocolate flavor" },
              ],
            },
          ],
        },
      },
      { "Which ice cream flavor?": "pistachio" },
    );

    expect(response).toEqual({
      outcome: "accepted",
      answers: {
        "Which ice cream flavor?": ["Other"],
      },
      annotations: {
        "Which ice cream flavor?": {
          notes: "pistachio",
        },
      },
    });
  });

  it("encodes interrupted dialogs as xAI cancelled responses", () => {
    expect(makeXAiAskUserQuestionCancelledResponse()).toEqual({
      outcome: "cancelled",
    });
  });

  it("does not echo preview annotations for multi-select answers", () => {
    const response = makeXAiAskUserQuestionResponse(
      {
        sessionId: "session-1",
        toolCallId: "tool-call-1",
        mode: "default",
        questions: [
          {
            question: "Which files should Grok touch?",
            multiSelect: true,
            options: [
              {
                label: "Tests",
                description: "Update tests",
                preview: "test preview",
              },
              {
                label: "Docs",
                description: "Update docs",
                preview: "docs preview",
              },
            ],
          },
        ],
      },
      { "Which files should Grok touch?": ["Tests", "Docs"] },
    );

    expect(response).toEqual({
      outcome: "accepted",
      answers: {
        "Which files should Grok touch?": ["Tests", "Docs"],
      },
    });
  });

  it.effect("resolves a hung standard prompt from xAI prompt completion", () =>
    Effect.gen(function* () {
      const runtime = yield* makePromptCompletionRuntime({
        T3_ACP_EMIT_XAI_PROMPT_COMPLETE_THEN_HANG: "1",
      });
      yield* runtime.start();

      const promptResult = yield* runtime.prompt({
        prompt: [{ type: "text", text: "hi" }],
      });
      const promptId = promptResult._meta?.promptId;

      expect(typeof promptId).toBe("string");
      expect(promptResult).toMatchObject({
        stopReason: "end_turn",
        _meta: {
          sessionId: "mock-session-1",
          promptId,
          requestId: promptId,
        },
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), TestClock.withLive),
  );

  // 2026-09-18: on an exhausted account every Grok turn ended in about half a
  // second with no content and no error, because this notification carried
  // stop_reason "error", folded into "end_turn", and won its race against the
  // failing prompt request. The turn must fail, carrying the reason.
  it.effect("fails the turn when xAI completes it with an error stop reason", () =>
    Effect.gen(function* () {
      const runtime = yield* makePromptCompletionRuntime({
        T3_ACP_EMIT_XAI_PROMPT_COMPLETE_THEN_HANG: "1",
        T3_ACP_XAI_PROMPT_COMPLETE_ERROR_RESULT:
          "API error (status 402 Payment Required): Grok Build usage balance exhausted",
      });
      yield* runtime.start();

      const failure = yield* Effect.flip(
        runtime.prompt({ prompt: [{ type: "text", text: "go" }] }),
      );

      expect(failure._tag).toBe("AcpRequestError");
      expect(String((failure as { message?: string }).message)).toMatch(
        /usage balance is exhausted/u,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), TestClock.withLive),
  );

  it.effect("ignores stale xAI completion from an already settled prompt", () =>
    Effect.gen(function* () {
      const runtime = yield* makePromptCompletionRuntime({
        T3_ACP_EMIT_STALE_XAI_PROMPT_COMPLETE_BEFORE_SECOND_HANG: "1",
      });
      yield* runtime.start();

      const firstPromptResult = yield* runtime.prompt({
        prompt: [{ type: "text", text: "first" }],
      });
      expect(firstPromptResult).toMatchObject({
        stopReason: "end_turn",
        _meta: { promptId: "mock-stale-xai-prompt-1" },
      });

      const secondPromptResult = yield* runtime.prompt({
        prompt: [{ type: "text", text: "second" }],
      });
      const secondPromptId = secondPromptResult._meta?.promptId;
      expect(typeof secondPromptId).toBe("string");
      expect(secondPromptId).not.toBe("mock-stale-xai-prompt-1");
      expect(secondPromptResult).toMatchObject({
        stopReason: "end_turn",
        _meta: {
          promptId: secondPromptId,
          requestId: secondPromptId,
        },
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), TestClock.withLive),
  );

  // 2026-12-24: the prompt settled one I/O turn after the notice, so reply text
  // that arrived in a later pipe read reached a closed turn and was dropped.
  it.effect("keeps the prompt open while its trailing updates are still arriving", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePromptCompletionRuntime;
      const prompt = yield* fake.prompt("prompt-1");
      yield* fake.complete({ promptId: "prompt-1" });

      yield* TestClock.adjust("200 millis");
      yield* fake.update();
      yield* TestClock.adjust("249 millis");
      expect(prompt.pollUnsafe()).toBeUndefined();

      yield* TestClock.adjust("1 millis");
      expect(yield* Fiber.join(prompt)).toMatchObject({
        stopReason: "end_turn",
        _meta: { promptId: "prompt-1" },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("does not let another session's updates keep a completed prompt open", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePromptCompletionRuntime;
      const prompt = yield* fake.prompt("prompt-1");
      yield* fake.complete({ promptId: "prompt-1" });

      yield* TestClock.adjust("200 millis");
      yield* fake.update("child-session");
      yield* TestClock.adjust("50 millis");
      expect(prompt.pollUnsafe()).toBeDefined();
    }).pipe(Effect.scoped),
  );

  it.effect("settles a completed prompt after two seconds when the session never goes quiet", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePromptCompletionRuntime;
      const prompt = yield* fake.prompt("prompt-1");
      yield* fake.complete({ promptId: "prompt-1" });

      for (let elapsedMillis = 100; elapsedMillis < 2_000; elapsedMillis += 100) {
        yield* TestClock.adjust("100 millis");
        yield* fake.update();
      }
      yield* TestClock.adjust("99 millis");
      expect(prompt.pollUnsafe()).toBeUndefined();

      yield* TestClock.adjust("1 millis");
      expect(yield* Fiber.join(prompt)).toMatchObject({ stopReason: "end_turn" });
    }).pipe(Effect.scoped),
  );

  it.effect("does not end the next prompt with a completion that carried no prompt id", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePromptCompletionRuntime;
      const first = yield* fake.prompt("prompt-1");
      yield* fake.complete();
      yield* fake.respond(0);
      yield* Fiber.join(first);

      const second = yield* fake.prompt("prompt-2");
      yield* TestClock.adjust("5 seconds");
      expect(second.pollUnsafe()).toBeUndefined();

      yield* fake.respond(1);
      yield* Fiber.join(second);
    }).pipe(Effect.scoped),
  );

  it.effect("ends one prompt for each completion that carried no prompt id", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePromptCompletionRuntime;
      const first = yield* fake.prompt("prompt-1");
      const second = yield* fake.prompt("prompt-2");
      yield* fake.complete();
      yield* fake.complete();

      yield* TestClock.adjust("250 millis");
      expect(first.pollUnsafe()).toBeDefined();
      expect(second.pollUnsafe()).toBeDefined();
    }).pipe(Effect.scoped),
  );

  it.effect("lets Stop cancel a completed prompt without waiting for quiet", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePromptCompletionRuntime;
      const prompt = yield* fake.prompt("prompt-1");
      yield* fake.complete({ promptId: "prompt-1" });

      yield* fake.runtime.cancel;
      // The clock never moves, so only the cancel can have settled this.
      expect(yield* Fiber.join(prompt)).toMatchObject({ stopReason: "cancelled" });
    }).pipe(Effect.scoped),
  );

  it.effect("fails a prompt at once when its completion carries an error", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePromptCompletionRuntime;
      const prompt = yield* fake.prompt("prompt-1");
      yield* fake.complete({
        promptId: "prompt-1",
        stopReason: "error",
        agentResult: "Grok could not finish.",
      });

      // The clock never moves, so a wait here would hang the test.
      const failure = yield* Effect.flip(Fiber.join(prompt));
      expect(failure.message).toContain("Grok could not finish.");
    }).pipe(Effect.scoped),
  );
});
