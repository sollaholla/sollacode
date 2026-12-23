/**
 * Interactive SDK callbacks (`canUseTool`, `AskUserQuestion`, `ExitPlanMode`,
 * and `onElicitation`) for Claude Agent adapter sessions.
 *
 * @module claudeAdapter/sessionStartup/interactiveCallbacks
 */
import {
  type CanUseTool,
  type ElicitationRequest,
  type ElicitationResult,
  type Options as ClaudeQueryOptions,
  type PermissionResult,
} from "@anthropic-ai/claude-agent-sdk";
import {
  ApprovalRequestId,
  type ProviderApprovalDecision,
  type ProviderSessionStartInput,
  type UserInputQuestion,
} from "@t3tools/contracts";
import { ACTION_APPROVAL_QUESTION_ID } from "@t3tools/shared/actionApproval";
import { describeAutomaticAnswers } from "@t3tools/shared/agentModeAnswer";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import { CLAUDE_SET_EFFORT_TOOL } from "../../../claudeAutoEffort.ts";
import { classifyRequestType, summarizeToolRequest } from "../../ClaudeToolClassification.ts";
import {
  asCanonicalTurnId,
  asRuntimeRequestId,
  extractExitPlanModePlan,
  nativeProviderRefs,
} from "../messageHelpers.ts";
import type { ClaudeAdapterRuntime } from "../sessionRuntime.ts";
import {
  type ClaudeSessionContext,
  type PendingApproval,
  type PendingUserInput,
  PROVIDER,
  toSessionPermissionUpdates,
} from "../types.ts";
import type { UserInputReply } from "../../../Services/ProviderAdapter.ts";

/**
 * Awaits `deferred` while honoring an SDK `AbortSignal`. Fires `onAbort`
 * immediately when the signal is already aborted (preventing hangs) and
 * always detaches the event listener on completion or interruption.
 */
export function awaitDeferredWithAbort<A>(
  signal: AbortSignal,
  deferred: Deferred.Deferred<A>,
  onAbort: () => void,
): Effect.Effect<A> {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      if (signal.aborted) {
        onAbort();
        return false;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      return true;
    }),
    () => Deferred.await(deferred),
    (registered) =>
      Effect.sync(() => {
        if (registered) {
          signal.removeEventListener("abort", onAbort);
        }
      }),
  );
}

export interface ClaudeInteractiveCallbacksInput {
  readonly runtime: Pick<
    ClaudeAdapterRuntime,
    "randomUUIDv4" | "makeEventStamp" | "offerRuntimeEvent" | "emitProposedPlanCompleted"
  >;
  readonly runtimeMode: ProviderSessionStartInput["runtimeMode"];
  readonly contextRef: Ref.Ref<ClaudeSessionContext | undefined>;
  readonly pendingApprovals: Map<ApprovalRequestId, PendingApproval>;
  readonly pendingUserInputs: Map<ApprovalRequestId, PendingUserInput>;
  readonly runFork: ReturnType<typeof Effect.runForkWith<never>>;
  readonly runPromise: ReturnType<typeof Effect.runPromiseWith<never>>;
}

export function makeClaudeInteractiveCallbacks(callbackInput: ClaudeInteractiveCallbacksInput): {
  readonly canUseTool: CanUseTool;
  readonly onElicitation: NonNullable<ClaudeQueryOptions["onElicitation"]>;
} {
  const {
    runtime: { randomUUIDv4, makeEventStamp, offerRuntimeEvent, emitProposedPlanCompleted },
    runtimeMode: sessionRuntimeMode,
    contextRef,
    pendingApprovals,
    pendingUserInputs,
    runFork,
    runPromise,
  } = callbackInput;

  /**
   * Handle AskUserQuestion tool calls by emitting a `user-input.requested`
   * runtime event and waiting for the user to respond via `respondToUserInput`.
   */
  const handleAskUserQuestion = Effect.fn("handleAskUserQuestion")(function* (
    context: ClaudeSessionContext,
    toolInput: Record<string, unknown>,
    callbackOptions: {
      readonly signal: AbortSignal;
      readonly toolUseID?: string;
    },
  ) {
    const requestId = ApprovalRequestId.make(yield* randomUUIDv4);

    // Parse questions from the SDK's AskUserQuestion input.
    // `id` MUST equal the full question text — Claude SDK >= 2.1.121 looks
    // up answers by question text in `mapToolResultToToolResultBlockParam`,
    // so the key the UI uses to keep its draft answer must match the SDK's
    // expected lookup key. See https://github.com/pingdotgg/t3code/issues/2388
    const rawQuestions = Array.isArray(toolInput.questions) ? toolInput.questions : [];
    const questions: Array<UserInputQuestion> = rawQuestions.map(
      (q: Record<string, unknown>, idx: number) => ({
        id: typeof q.question === "string" && q.question.length > 0 ? q.question : `q-${idx}`,
        header: typeof q.header === "string" ? q.header : `Question ${idx + 1}`,
        question: typeof q.question === "string" ? q.question : "",
        options: Array.isArray(q.options)
          ? q.options.map((opt: Record<string, unknown>) => ({
              label: typeof opt.label === "string" ? opt.label : "",
              description: typeof opt.description === "string" ? opt.description : "",
            }))
          : [],
        multiSelect: typeof q.multiSelect === "boolean" ? q.multiSelect : false,
      }),
    );

    const replyDeferred = yield* Deferred.make<UserInputReply>();
    let aborted = false;
    const settleAsAborted = Effect.suspend(() => {
      if (!pendingUserInputs.has(requestId)) {
        return Effect.void;
      }
      aborted = true;
      pendingUserInputs.delete(requestId);
      return Deferred.succeed(replyDeferred, { answers: {} }).pipe(Effect.ignore);
    });
    const pendingInput: PendingUserInput = {
      questions,
      reply: replyDeferred,
      cancel: settleAsAborted,
    };

    // Emit user-input.requested so the UI can present the questions.
    const requestedStamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "user-input.requested",
      eventId: requestedStamp.eventId,
      provider: PROVIDER,
      createdAt: requestedStamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState
        ? {
            turnId: asCanonicalTurnId(context.turnState.turnId),
          }
        : {}),
      requestId: asRuntimeRequestId(requestId),
      payload: { questions },
      providerRefs: nativeProviderRefs(context, {
        providerItemId: callbackOptions.toolUseID,
      }),
      raw: {
        source: "claude.sdk.permission",
        method: "canUseTool/AskUserQuestion",
        payload: {
          toolName: "AskUserQuestion",
          input: toolInput,
        },
      },
    });

    pendingUserInputs.set(requestId, pendingInput);

    // Handle abort (e.g. turn interrupted while waiting for user input).
    const onAbort = () => {
      runFork(settleAsAborted);
    };

    // Block until the user provides answers.
    const { answers, automatic } = yield* awaitDeferredWithAbort(
      callbackOptions.signal,
      replyDeferred,
      onAbort,
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          pendingUserInputs.delete(requestId);
        }),
      ),
    );

    // Emit user-input.resolved so the UI knows the interaction completed.
    const resolvedStamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "user-input.resolved",
      eventId: resolvedStamp.eventId,
      provider: PROVIDER,
      createdAt: resolvedStamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState
        ? {
            turnId: asCanonicalTurnId(context.turnState.turnId),
          }
        : {}),
      requestId: asRuntimeRequestId(requestId),
      payload: { answers },
      providerRefs: nativeProviderRefs(context, {
        providerItemId: callbackOptions.toolUseID,
      }),
      raw: {
        source: "claude.sdk.permission",
        method: "canUseTool/AskUserQuestion/resolved",
        payload: { answers },
      },
    });

    if (aborted) {
      return {
        behavior: "deny",
        message: "User cancelled tool execution.",
      } satisfies PermissionResult;
    }

    // Return the answers to the SDK in the expected format:
    // { questions: [...], answers: { questionText: selectedLabel } }
    return {
      behavior: "allow",
      updatedInput: {
        questions: toolInput.questions,
        answers: automatic ? describeAutomaticAnswers(answers) : answers,
      },
    } satisfies PermissionResult;
  });

  const canUseToolEffect = Effect.fn("canUseTool")(function* (
    toolName: Parameters<CanUseTool>[0],
    toolInput: Parameters<CanUseTool>[1],
    callbackOptions: Parameters<CanUseTool>[2],
  ) {
    const context = yield* Ref.get(contextRef);
    if (!context) {
      return {
        behavior: "deny",
        message: "Claude session context is unavailable.",
      } satisfies PermissionResult;
    }

    // Handle AskUserQuestion: surface clarifying questions to the
    // user via the user-input runtime event channel, regardless of
    // runtime mode (plan mode relies on this heavily).
    if (toolName === "AskUserQuestion") {
      return yield* handleAskUserQuestion(context, toolInput, callbackOptions);
    }

    if (toolName === "ExitPlanMode") {
      const planMarkdown = extractExitPlanModePlan(toolInput);
      if (planMarkdown) {
        yield* emitProposedPlanCompleted(context, {
          planMarkdown,
          toolUseId: callbackOptions.toolUseID,
          rawSource: "claude.sdk.permission",
          rawMethod: "canUseTool/ExitPlanMode",
          rawPayload: {
            toolName,
            input: toolInput,
          },
        });
      }

      return {
        behavior: "deny",
        message:
          "The client captured your proposed plan. Stop here and wait for the user's feedback or implementation request in a later turn.",
      } satisfies PermissionResult;
    }

    const runtimeMode = sessionRuntimeMode ?? "full-access";
    // set_effort changes nothing outside the session's own reasoning effort.
    if (runtimeMode === "full-access" || toolName === CLAUDE_SET_EFFORT_TOOL) {
      return {
        behavior: "allow",
        updatedInput: toolInput,
      } satisfies PermissionResult;
    }

    const requestId = ApprovalRequestId.make(yield* randomUUIDv4);
    const requestType = classifyRequestType(toolName);
    const detail = summarizeToolRequest(toolName, toolInput);
    const decisionDeferred = yield* Deferred.make<ProviderApprovalDecision>();
    const pendingApproval: PendingApproval = {
      requestType,
      detail,
      decision: decisionDeferred,
      ...(callbackOptions.suggestions ? { suggestions: callbackOptions.suggestions } : {}),
    };

    const requestedStamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "request.opened",
      eventId: requestedStamp.eventId,
      provider: PROVIDER,
      createdAt: requestedStamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
      requestId: asRuntimeRequestId(requestId),
      payload: {
        requestType,
        detail,
        args: {
          toolName,
          input: toolInput,
          ...(callbackOptions.toolUseID ? { toolUseId: callbackOptions.toolUseID } : {}),
        },
      },
      providerRefs: nativeProviderRefs(context, {
        providerItemId: callbackOptions.toolUseID,
      }),
      raw: {
        source: "claude.sdk.permission",
        method: "canUseTool/request",
        payload: {
          toolName,
          input: toolInput,
        },
      },
    });

    pendingApprovals.set(requestId, pendingApproval);

    const onAbort = () => {
      if (!pendingApprovals.has(requestId)) {
        return;
      }
      pendingApprovals.delete(requestId);
      runFork(Deferred.succeed(decisionDeferred, "cancel"));
    };

    const decision = yield* awaitDeferredWithAbort(
      callbackOptions.signal,
      decisionDeferred,
      onAbort,
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          pendingApprovals.delete(requestId);
        }),
      ),
    );

    const resolvedStamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "request.resolved",
      eventId: resolvedStamp.eventId,
      provider: PROVIDER,
      createdAt: resolvedStamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
      requestId: asRuntimeRequestId(requestId),
      payload: {
        requestType,
        decision,
      },
      providerRefs: nativeProviderRefs(context, {
        providerItemId: callbackOptions.toolUseID,
      }),
      raw: {
        source: "claude.sdk.permission",
        method: "canUseTool/decision",
        payload: {
          decision,
        },
      },
    });

    if (decision === "accept" || decision === "acceptForSession") {
      return {
        behavior: "allow",
        updatedInput: toolInput,
        ...(decision === "acceptForSession"
          ? {
              updatedPermissions: toSessionPermissionUpdates(toolName, pendingApproval.suggestions),
            }
          : {}),
      } satisfies PermissionResult;
    }

    return {
      behavior: "deny",
      message:
        decision === "cancel" ? "User cancelled tool execution." : "User declined tool execution.",
    } satisfies PermissionResult;
  });

  const canUseTool: CanUseTool = (toolName, toolInput, callbackOptions) =>
    runPromise(canUseToolEffect(toolName, toolInput, callbackOptions));

  const handleElicitationEffect = Effect.fn("handleElicitation")(function* (
    request: ElicitationRequest,
    callbackOptions: { readonly signal: AbortSignal },
  ) {
    const context = yield* Ref.get(contextRef);
    const requestedSchema = request.requestedSchema;
    const properties =
      requestedSchema && typeof requestedSchema.properties === "object"
        ? requestedSchema.properties
        : undefined;
    const approvalProperty =
      properties && !Array.isArray(properties)
        ? (properties as Record<string, unknown>)[ACTION_APPROVAL_QUESTION_ID]
        : undefined;

    // Solla currently renders only its reserved external-action approval
    // elicitation. Let Claude decline unrelated MCP forms instead of
    // pretending it collected values the client never showed.
    if (
      !context ||
      request.mode !== "form" ||
      !approvalProperty ||
      typeof approvalProperty !== "object" ||
      Array.isArray(approvalProperty)
    ) {
      return { action: "decline" } satisfies ElicitationResult;
    }

    const property = approvalProperty as Record<string, unknown>;
    const defaultAnswer =
      typeof property.default === "string" && property.default.trim().length > 0
        ? property.default.trim()
        : undefined;
    if (property.type !== "string" || !defaultAnswer) {
      return { action: "decline" } satisfies ElicitationResult;
    }

    const requestId = ApprovalRequestId.make(yield* randomUUIDv4);
    const questions: ReadonlyArray<UserInputQuestion> = [
      {
        id: ACTION_APPROVAL_QUESTION_ID,
        header: "Approval",
        question: request.message,
        options: [
          {
            label: defaultAnswer,
            description: `Select ${defaultAnswer}.`,
          },
        ],
        multiSelect: false,
      },
    ];
    const replyDeferred = yield* Deferred.make<UserInputReply>();
    let aborted = false;

    const requestedStamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "user-input.requested",
      eventId: requestedStamp.eventId,
      provider: PROVIDER,
      createdAt: requestedStamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState
        ? {
            turnId: asCanonicalTurnId(context.turnState.turnId),
          }
        : {}),
      requestId: asRuntimeRequestId(requestId),
      payload: { questions },
      providerRefs: {},
      raw: {
        source: "claude.sdk.permission",
        method: "onElicitation",
        payload: request,
      },
    });

    const settleAsAborted = Effect.suspend(() => {
      if (!pendingUserInputs.has(requestId)) return Effect.void;
      aborted = true;
      pendingUserInputs.delete(requestId);
      return Deferred.succeed(replyDeferred, { answers: {} }).pipe(Effect.ignore);
    });
    pendingUserInputs.set(requestId, {
      questions,
      reply: replyDeferred,
      cancel: settleAsAborted,
    });

    const onAbort = () => {
      runFork(settleAsAborted);
    };

    const { answers } = yield* awaitDeferredWithAbort(
      callbackOptions.signal,
      replyDeferred,
      onAbort,
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          pendingUserInputs.delete(requestId);
        }),
      ),
    );

    const resolvedStamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "user-input.resolved",
      eventId: resolvedStamp.eventId,
      provider: PROVIDER,
      createdAt: resolvedStamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState
        ? {
            turnId: asCanonicalTurnId(context.turnState.turnId),
          }
        : {}),
      requestId: asRuntimeRequestId(requestId),
      payload: { answers },
      providerRefs: {},
      raw: {
        source: "claude.sdk.permission",
        method: "onElicitation/resolved",
        payload: { answers },
      },
    });

    if (aborted) return { action: "cancel" } satisfies ElicitationResult;

    const answer = answers[ACTION_APPROVAL_QUESTION_ID];
    const answerText =
      typeof answer === "string"
        ? answer
        : Array.isArray(answer)
          ? answer.find((entry): entry is string => typeof entry === "string")
          : answer &&
              typeof answer === "object" &&
              "answers" in answer &&
              Array.isArray(answer.answers)
            ? answer.answers.find((entry): entry is string => typeof entry === "string")
            : undefined;
    if (!answerText || answerText.trim().length === 0) {
      return { action: "decline" } satisfies ElicitationResult;
    }

    return {
      action: "accept",
      content: {
        [ACTION_APPROVAL_QUESTION_ID]: answerText.trim(),
      },
    } satisfies ElicitationResult;
  });

  const onElicitation: NonNullable<ClaudeQueryOptions["onElicitation"]> = (
    request,
    callbackOptions,
  ) => runPromise(handleElicitationEffect(request, callbackOptions));

  return {
    canUseTool,
    onElicitation,
  };
}
