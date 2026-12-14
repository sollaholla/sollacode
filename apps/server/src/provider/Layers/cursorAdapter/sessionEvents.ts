/**
 * Cursor ACP extension request/notification handlers and runtime event stream
 * bridging for CursorAdapter sessions.
 *
 * @module cursorAdapter/sessionEvents
 */
import {
  ApprovalRequestId,
  type EventId,
  isVibeReviewThreadId,
  type ProviderApprovalDecision,
  type ProviderRuntimeEvent,
  type ProviderUserInputAnswers,
  RuntimeItemId,
  RuntimeRequestId,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import {
  isAllowedVibeReviewerShellCommand,
  isReadOnlyVibeReviewerTool,
} from "../../../vibe/reviewerPolicy.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as EffectAcpErrors from "effect-acp/errors";

import { acpPermissionOutcome } from "../../acp/AcpAdapterSupport.ts";
import {
  makeAcpAssistantItemEvent,
  makeAcpContentDeltaEvent,
  makeAcpReasoningItemEvent,
  makeAcpRequestOpenedEvent,
  makeAcpRequestResolvedEvent,
  makeAcpToolCallEvent,
} from "../../acp/AcpCoreRuntimeEvents.ts";
import { parsePermissionRequest } from "../../acp/AcpRuntimeModel.ts";
import type * as AcpSessionRuntime from "../../acp/AcpSessionRuntime.ts";
import {
  CursorAskQuestionRequest,
  CursorCreatePlanRequest,
  CursorUpdateTodosRequest,
  extractAskQuestions,
  extractPlanMarkdown,
  extractTodosAsPlan,
} from "../../acp/CursorAcpExtension.ts";
import { type ProviderAdapterRequestError } from "../../Errors.ts";
import {
  type CursorSessionContext,
  encodeJsonStringForDiagnostics,
  type PendingApproval,
  type PendingUserInput,
  PROVIDER,
  selectAutoApprovedPermissionOption,
} from "./sessionConfig.ts";

export interface CursorSessionEventDeps {
  readonly randomUUIDv4: Effect.Effect<string, ProviderAdapterRequestError>;
  readonly makeEventStamp: () => Effect.Effect<
    { readonly eventId: EventId; readonly createdAt: string },
    ProviderAdapterRequestError
  >;
  readonly offerRuntimeEvent: (event: ProviderRuntimeEvent) => Effect.Effect<void>;
  readonly logNative: (
    threadId: ThreadId,
    method: string,
    payload: unknown,
    source: "acp.jsonrpc" | "acp.cursor.extension",
  ) => Effect.Effect<void, ProviderAdapterRequestError>;
  readonly emitPlanUpdate: (
    ctx: CursorSessionContext,
    payload: {
      readonly explanation?: string | null;
      readonly plan: ReadonlyArray<{
        readonly step: string;
        readonly status: "pending" | "inProgress" | "completed";
      }>;
    },
    rawPayload: unknown,
    source: "acp.jsonrpc" | "acp.cursor.extension",
    method: string,
  ) => Effect.Effect<void, ProviderAdapterRequestError>;
}

const mapExtensionFailure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.mapError(
      (cause) =>
        new EffectAcpErrors.AcpTransportError({
          detail: "Failed to process Cursor ACP extension event.",
          cause,
        }),
    ),
  );

export const registerCursorAcpHandlers = Effect.fn("registerCursorAcpHandlers")(function* (input: {
  readonly deps: CursorSessionEventDeps;
  readonly acp: AcpSessionRuntime.AcpSessionRuntime["Service"];
  readonly threadId: ThreadId;
  readonly runtimeMode: RuntimeMode;
  readonly pendingApprovals: Map<ApprovalRequestId, PendingApproval>;
  readonly pendingUserInputs: Map<ApprovalRequestId, PendingUserInput>;
  readonly getContext: () => CursorSessionContext | undefined;
}) {
  const {
    deps: { randomUUIDv4, makeEventStamp, offerRuntimeEvent, logNative, emitPlanUpdate },
    acp,
    threadId,
    runtimeMode,
    pendingApprovals,
    pendingUserInputs,
    getContext,
  } = input;

  const handleAskQuestion = Effect.fnUntraced(
    function* (params: typeof CursorAskQuestionRequest.Type) {
      yield* logNative(threadId, "cursor/ask_question", params, "acp.cursor.extension");
      const requestId = ApprovalRequestId.make(yield* randomUUIDv4);
      const runtimeRequestId = RuntimeRequestId.make(requestId);
      const answers = yield* Deferred.make<ProviderUserInputAnswers>();
      pendingUserInputs.set(requestId, { answers });
      yield* offerRuntimeEvent({
        type: "user-input.requested",
        ...(yield* makeEventStamp()),
        provider: PROVIDER,
        threadId,
        turnId: getContext()?.activeTurnId,
        requestId: runtimeRequestId,
        payload: { questions: extractAskQuestions(params) },
        raw: {
          source: "acp.cursor.extension",
          method: "cursor/ask_question",
          payload: params,
        },
      });
      const resolved = yield* Deferred.await(answers);
      pendingUserInputs.delete(requestId);
      yield* offerRuntimeEvent({
        type: "user-input.resolved",
        ...(yield* makeEventStamp()),
        provider: PROVIDER,
        threadId,
        turnId: getContext()?.activeTurnId,
        requestId: runtimeRequestId,
        payload: { answers: resolved },
      });
      return { answers: resolved };
    },
    (effect) => mapExtensionFailure(effect),
  );

  const handleCreatePlan = Effect.fnUntraced(
    function* (params: typeof CursorCreatePlanRequest.Type) {
      yield* logNative(threadId, "cursor/create_plan", params, "acp.cursor.extension");
      yield* offerRuntimeEvent({
        type: "turn.proposed.completed",
        ...(yield* makeEventStamp()),
        provider: PROVIDER,
        threadId,
        turnId: getContext()?.activeTurnId,
        // The plan's identity, so a second plan in the same turn
        // is kept beside the first instead of replacing it.
        ...(params.toolCallId.trim().length > 0
          ? { itemId: RuntimeItemId.make(params.toolCallId.trim()) }
          : {}),
        payload: { planMarkdown: extractPlanMarkdown(params) },
        raw: {
          source: "acp.cursor.extension",
          method: "cursor/create_plan",
          payload: params,
        },
      });
      return { accepted: true } as const;
    },
    (effect) => mapExtensionFailure(effect),
  );

  const handleUpdateTodos = Effect.fnUntraced(
    function* (params: typeof CursorUpdateTodosRequest.Type) {
      yield* logNative(threadId, "cursor/update_todos", params, "acp.cursor.extension");
      const ctx = getContext();
      if (ctx) {
        yield* emitPlanUpdate(
          ctx,
          extractTodosAsPlan(params),
          params,
          "acp.cursor.extension",
          "cursor/update_todos",
        );
      }
    },
    (effect) => mapExtensionFailure(effect),
  );

  const handlePermissionRequest = Effect.fnUntraced(
    function* (params: Parameters<Parameters<typeof acp.handleRequestPermission>[0]>[0]) {
      yield* logNative(threadId, "session/request_permission", params, "acp.jsonrpc");
      if (runtimeMode === "full-access") {
        const autoApprovedOptionId = selectAutoApprovedPermissionOption(params);
        if (autoApprovedOptionId !== undefined) {
          return {
            outcome: {
              outcome: "selected" as const,
              optionId: autoApprovedOptionId,
            },
          };
        }
      }
      const permissionRequest = parsePermissionRequest(params);
      if (isVibeReviewThreadId(threadId)) {
        const allowed =
          permissionRequest.kind === "read" ||
          permissionRequest.kind === "search" ||
          ((permissionRequest.kind === "execute" || permissionRequest.kind === "command") &&
            isAllowedVibeReviewerShellCommand(
              permissionRequest.toolCall?.command ?? permissionRequest.detail ?? "",
              threadId,
            )) ||
          isReadOnlyVibeReviewerTool(permissionRequest.kind, permissionRequest.detail);
        return {
          outcome: {
            outcome: "selected" as const,
            optionId: acpPermissionOutcome(allowed ? "accept" : "decline"),
          },
        };
      }
      const requestId = ApprovalRequestId.make(yield* randomUUIDv4);
      const runtimeRequestId = RuntimeRequestId.make(requestId);
      const decision = yield* Deferred.make<ProviderApprovalDecision>();
      pendingApprovals.set(requestId, {
        decision,
        kind: permissionRequest.kind,
      });
      yield* offerRuntimeEvent(
        makeAcpRequestOpenedEvent({
          stamp: yield* makeEventStamp(),
          provider: PROVIDER,
          threadId,
          turnId: getContext()?.activeTurnId,
          requestId: runtimeRequestId,
          permissionRequest,
          detail:
            permissionRequest.detail ??
            encodeJsonStringForDiagnostics(params)?.slice(0, 2000) ??
            "[unserializable params]",
          args: params,
          source: "acp.jsonrpc",
          method: "session/request_permission",
          rawPayload: params,
        }),
      );
      const resolved = yield* Deferred.await(decision);
      pendingApprovals.delete(requestId);
      yield* offerRuntimeEvent(
        makeAcpRequestResolvedEvent({
          stamp: yield* makeEventStamp(),
          provider: PROVIDER,
          threadId,
          turnId: getContext()?.activeTurnId,
          requestId: runtimeRequestId,
          permissionRequest,
          decision: resolved,
        }),
      );
      return {
        outcome:
          resolved === "cancel"
            ? ({ outcome: "cancelled" } as const)
            : {
                outcome: "selected" as const,
                optionId: acpPermissionOutcome(resolved),
              },
      };
    },
    (effect) => mapExtensionFailure(effect),
  );

  yield* acp.handleExtRequest("cursor/ask_question", CursorAskQuestionRequest, handleAskQuestion);
  yield* acp.handleExtRequest("cursor/create_plan", CursorCreatePlanRequest, handleCreatePlan);
  yield* acp.handleExtNotification(
    "cursor/update_todos",
    CursorUpdateTodosRequest,
    handleUpdateTodos,
  );
  yield* acp.handleRequestPermission(handlePermissionRequest);
});

export const forkCursorNotificationStream = Effect.fn("forkCursorNotificationStream")(
  function* (input: {
    readonly deps: CursorSessionEventDeps;
    readonly ctx: CursorSessionContext;
    readonly sessionScope: Scope.Closeable;
  }) {
    const {
      deps: { makeEventStamp, offerRuntimeEvent, logNative, emitPlanUpdate },
      ctx,
      sessionScope,
    } = input;

    const handleAcpEvent = Effect.fnUntraced(function* (
      event: Stream.Success<ReturnType<typeof ctx.acp.getEvents>>,
    ) {
      switch (event._tag) {
        case "EventStreamBarrier":
          yield* Deferred.succeed(event.acknowledge, undefined);
          return;
        case "ModeChanged":
          return;
        case "AssistantItemStarted":
          yield* offerRuntimeEvent(
            makeAcpAssistantItemEvent({
              stamp: yield* makeEventStamp(),
              provider: PROVIDER,
              threadId: ctx.threadId,
              turnId: ctx.activeTurnId,
              itemId: event.itemId,
              lifecycle: "item.started",
            }),
          );
          return;
        case "AssistantItemCompleted":
          yield* offerRuntimeEvent(
            makeAcpAssistantItemEvent({
              stamp: yield* makeEventStamp(),
              provider: PROVIDER,
              threadId: ctx.threadId,
              turnId: ctx.activeTurnId,
              itemId: event.itemId,
              lifecycle: "item.completed",
            }),
          );
          return;
        case "PlanUpdated":
          yield* logNative(ctx.threadId, "session/update", event.rawPayload, "acp.jsonrpc");
          yield* emitPlanUpdate(
            ctx,
            event.payload,
            event.rawPayload,
            "acp.jsonrpc",
            "session/update",
          );
          return;
        case "ToolCallUpdated":
          yield* logNative(ctx.threadId, "session/update", event.rawPayload, "acp.jsonrpc");
          yield* offerRuntimeEvent(
            makeAcpToolCallEvent({
              stamp: yield* makeEventStamp(),
              provider: PROVIDER,
              threadId: ctx.threadId,
              turnId: ctx.activeTurnId,
              toolCall: event.toolCall,
              rawPayload: event.rawPayload,
            }),
          );
          return;
        case "UsageUpdated":
          return;
        case "ContentDelta":
          yield* logNative(ctx.threadId, "session/update", event.rawPayload, "acp.jsonrpc");
          yield* offerRuntimeEvent(
            makeAcpContentDeltaEvent({
              stamp: yield* makeEventStamp(),
              provider: PROVIDER,
              threadId: ctx.threadId,
              turnId: ctx.activeTurnId,
              ...(event.itemId ? { itemId: event.itemId } : {}),
              text: event.text,
              streamKind: event.streamKind,
              rawPayload: event.rawPayload,
            }),
          );
          if (event.streamKind === "reasoning_text" && !ctx.reasoningAnnounced) {
            ctx.reasoningAnnounced = true;
            yield* offerRuntimeEvent(
              makeAcpReasoningItemEvent({
                stamp: yield* makeEventStamp(),
                provider: PROVIDER,
                threadId: ctx.threadId,
                turnId: ctx.activeTurnId,
                rawPayload: event.rawPayload,
              }),
            );
          }
          return;
      }
    });

    return yield* Stream.runDrain(Stream.mapEffect(ctx.acp.getEvents(), handleAcpEvent)).pipe(
      Effect.catch((cause) =>
        Effect.logError("Failed to process Cursor runtime notification.", { cause }),
      ),
      // Session-scoped, not caller-scoped: startSession may run inside a
      // short-lived obligation executor fiber, and a child fork dies
      // with its parent — leaving the session deaf to notifications.
      Effect.forkIn(sessionScope),
    );
  },
);
