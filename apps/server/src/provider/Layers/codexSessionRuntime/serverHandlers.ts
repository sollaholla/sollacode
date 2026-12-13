import {
  ApprovalRequestId,
  isVibeReviewThreadId,
  type ProviderApprovalDecision,
  ProviderItemId,
  type ProviderRequestKind,
  type ProviderUserInputAnswers,
  TurnId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as CodexErrors from "effect-codex-app-server/errors";
import * as CodexRpc from "effect-codex-app-server/rpc";
import type * as EffectCodexSchema from "effect-codex-app-server/schema";

import {
  CODEX_BACKGROUND_TASK_METHOD,
  routeCodexBackgroundNotification,
} from "../CodexSubagentRouting.ts";
import {
  codexBackgroundImageViewEvent,
  hydrateCodexBackgroundTaskMetadata,
} from "./backgroundTasks.ts";
import { isReviewerToolApproval } from "./reviewerIsolation.ts";
import {
  isMcpToolApproval,
  mcpFormElicitationContent,
  mcpFormElicitationQuestions,
  toCodexUserInputAnswers,
} from "./mcpElicitation.ts";
import {
  classifyCodexStderrLine,
  currentProviderThreadId,
  updateSession,
} from "./protocolParams.ts";
import type { CodexServerNotification, CodexSessionRuntimeState } from "./types.ts";

function makeCodexServerNotification<M extends CodexRpc.ServerNotificationMethod>(
  method: M,
  params: CodexRpc.ServerNotificationParamsByMethod[M],
): CodexServerNotification {
  return { method, params } as CodexServerNotification;
}

function readRouteFields(notification: CodexServerNotification): {
  readonly turnId: TurnId | undefined;
  readonly itemId: ProviderItemId | undefined;
} {
  switch (notification.method) {
    case "thread/started":
      return {
        turnId: undefined,
        itemId: undefined,
      };
    case "turn/started":
    case "turn/completed":
      return {
        turnId: TurnId.make(notification.params.turn.id),
        itemId: undefined,
      };
    case "error":
      return {
        turnId: TurnId.make(notification.params.turnId),
        itemId: undefined,
      };
    case "turn/diff/updated":
    case "turn/plan/updated":
      return {
        turnId: TurnId.make(notification.params.turnId),
        itemId: undefined,
      };
    case "serverRequest/resolved":
      return {
        turnId: undefined,
        itemId: undefined,
      };
    case "item/started":
    case "item/completed":
      return {
        turnId: TurnId.make(notification.params.turnId),
        itemId: ProviderItemId.make(notification.params.item.id),
      };
    case "item/agentMessage/delta":
    case "item/plan/delta":
    case "item/commandExecution/outputDelta":
    case "item/commandExecution/terminalInteraction":
    case "item/fileChange/outputDelta":
    case "item/fileChange/patchUpdated":
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/summaryPartAdded":
    case "item/reasoning/textDelta":
      return {
        turnId: TurnId.make(notification.params.turnId),
        itemId: ProviderItemId.make(notification.params.itemId),
      };
    default:
      return {
        turnId: undefined,
        itemId: undefined,
      };
  }
}

export const registerCodexSessionHandlers = (state: CodexSessionRuntimeState) =>
  Effect.gen(function* () {
    const {
      options,
      runtimeScope,
      child,
      client,
      serverNotifications,
      sessionRef,
      pendingApprovalsRef,
      approvalCorrelationsRef,
      pendingUserInputsRef,
      backgroundTasks,
      providerThreadReady,
      closedRef,
      randomUUIDv4,
      emitEvent,
      emitSessionEvent,
    } = state;

    const handleRawNotification = (notification: CodexServerNotification) =>
      Effect.gen(function* () {
        const payload = notification.params;
        const route = readRouteFields(notification);
        // Startup notifications can precede thread/start or thread/resume returning.
        // Keep them queued until the authoritative root ID is bound.
        const rootProviderThreadId = yield* Deferred.await(providerThreadReady);
        const currentSession = yield* Ref.get(sessionRef);
        const backgroundTask = routeCodexBackgroundNotification({
          rootProviderThreadId,
          rootTurnId: currentSession.activeTurnId,
          method: notification.method,
          params: payload,
          tasks: backgroundTasks,
        });
        if (backgroundTask !== undefined) {
          if (backgroundTask)
            yield* emitEvent({
              kind: "notification",
              threadId: options.threadId,
              method: CODEX_BACKGROUND_TASK_METHOD,
              ...(backgroundTask.parentTurnId ? { turnId: backgroundTask.parentTurnId } : {}),
              payload: backgroundTask,
            });
          const imageView = codexBackgroundImageViewEvent(
            notification,
            options.threadId,
            backgroundTasks,
          );
          if (imageView) yield* emitEvent(imageView);
          if (backgroundTask?.discovered) {
            yield* hydrateCodexBackgroundTaskMetadata({
              providerThreadId: backgroundTask.providerThreadId,
              tasks: backgroundTasks,
              readThread: (threadId) =>
                client.request("thread/read", { threadId, includeTurns: false }),
            }).pipe(
              Effect.flatMap((metadata) =>
                metadata
                  ? emitEvent({
                      kind: "notification",
                      threadId: options.threadId,
                      method: CODEX_BACKGROUND_TASK_METHOD,
                      ...(metadata.parentTurnId ? { turnId: metadata.parentTurnId } : {}),
                      payload: metadata,
                    })
                  : Effect.void,
              ),
              Effect.forkIn(runtimeScope),
            );
          }
          return;
        }

        let requestId: ApprovalRequestId | undefined;
        let requestKind: ProviderRequestKind | undefined;
        let turnId = route.turnId;
        let itemId = route.itemId;

        if (notification.method === "serverRequest/resolved") {
          const rawRequestId =
            typeof notification.params.requestId === "string"
              ? notification.params.requestId
              : String(notification.params.requestId);
          const correlation = rawRequestId
            ? (yield* Ref.get(approvalCorrelationsRef)).get(rawRequestId)
            : undefined;
          if (correlation) {
            requestId = correlation.requestId;
            requestKind = correlation.requestKind;
            turnId = correlation.turnId ?? turnId;
            itemId = correlation.itemId ?? itemId;
            yield* Ref.update(approvalCorrelationsRef, (current) => {
              const next = new Map(current);
              next.delete(rawRequestId);
              return next;
            });
          }
        }

        yield* emitEvent({
          kind: "notification",
          threadId: options.threadId,
          method: notification.method,
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId } : {}),
          ...(requestId ? { requestId } : {}),
          ...(requestKind ? { requestKind } : {}),
          ...(notification.method === "item/agentMessage/delta"
            ? { textDelta: notification.params.delta }
            : {}),
          ...(payload !== undefined ? { payload } : {}),
        });
      });

    const currentSessionProviderThreadId = Effect.map(Ref.get(sessionRef), currentProviderThreadId);

    yield* client.handleServerNotification("thread/started", (payload) =>
      currentSessionProviderThreadId.pipe(
        Effect.flatMap((providerThreadId) => {
          if (!providerThreadId || payload.thread.id !== providerThreadId) {
            return Effect.void;
          }
          return updateSession(sessionRef, {
            resumeCursor: { threadId: payload.thread.id },
          });
        }),
      ),
    );

    yield* client.handleServerNotification("turn/started", (payload) =>
      currentSessionProviderThreadId.pipe(
        Effect.flatMap((providerThreadId) => {
          if (providerThreadId && payload.threadId !== providerThreadId) {
            return Effect.void;
          }
          return updateSession(sessionRef, {
            status: "running",
            activeTurnId: TurnId.make(payload.turn.id),
          });
        }),
      ),
    );

    yield* client.handleServerNotification("turn/completed", (payload) =>
      currentSessionProviderThreadId.pipe(
        Effect.flatMap((providerThreadId) => {
          if (providerThreadId && payload.threadId !== providerThreadId) {
            return Effect.void;
          }
          const lastError =
            payload.turn.status === "failed" && "error" in payload.turn && payload.turn.error
              ? payload.turn.error.message
              : undefined;
          return updateSession(sessionRef, {
            status: payload.turn.status === "failed" ? "error" : "ready",
            activeTurnId: undefined,
            ...(lastError ? { lastError } : {}),
          });
        }),
      ),
    );

    yield* client.handleServerNotification("error", (payload) =>
      currentSessionProviderThreadId.pipe(
        Effect.flatMap((providerThreadId) => {
          const payloadThreadId = payload.threadId;
          if (providerThreadId && payloadThreadId && payloadThreadId !== providerThreadId) {
            return Effect.void;
          }
          const errorMessage = payload.error.message;
          const willRetry = payload.willRetry;
          return updateSession(sessionRef, {
            status: willRetry ? "running" : "error",
            ...(errorMessage ? { lastError: errorMessage } : {}),
          });
        }),
      ),
    );

    // The runtime mode is fixed for a session: changing it restarts the session.
    const reviewer = isVibeReviewThreadId(options.threadId);
    const acceptsEveryRequest = options.runtimeMode === "full-access";

    yield* client.handleServerRequest("item/commandExecution/requestApproval", (payload) =>
      Effect.gen(function* () {
        if (reviewer) return { decision: "decline" as const };
        if (acceptsEveryRequest) {
          return {
            decision: "accept",
          } satisfies EffectCodexSchema.CommandExecutionRequestApprovalResponse;
        }
        const requestId = ApprovalRequestId.make(yield* randomUUIDv4("command-approval-request"));
        const turnId = TurnId.make(payload.turnId);
        const itemId = ProviderItemId.make(payload.itemId);
        const decision = yield* Deferred.make<ProviderApprovalDecision>();

        yield* Ref.update(pendingApprovalsRef, (current) => {
          const next = new Map(current);
          next.set(requestId, {
            requestId,
            jsonRpcId: payload.approvalId ?? payload.itemId,
            requestKind: "command",
            turnId,
            itemId,
            decision,
          });
          return next;
        });
        yield* Ref.update(approvalCorrelationsRef, (current) => {
          const next = new Map(current);
          next.set(payload.approvalId ?? payload.itemId, {
            requestId,
            requestKind: "command",
            turnId,
            itemId,
          });
          return next;
        });

        yield* emitEvent({
          kind: "request",
          threadId: options.threadId,
          method: "item/commandExecution/requestApproval",
          requestId,
          requestKind: "command",
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId } : {}),
          payload,
        });

        const resolved = yield* Deferred.await(decision).pipe(
          Effect.ensuring(
            Ref.update(pendingApprovalsRef, (current) => {
              const next = new Map(current);
              next.delete(requestId);
              return next;
            }),
          ),
        );
        return {
          decision: resolved,
        } satisfies EffectCodexSchema.CommandExecutionRequestApprovalResponse;
      }),
    );

    yield* client.handleServerRequest("item/fileChange/requestApproval", (payload) =>
      Effect.gen(function* () {
        if (reviewer) return { decision: "decline" as const };
        if (acceptsEveryRequest) {
          return {
            decision: "accept",
          } satisfies EffectCodexSchema.FileChangeRequestApprovalResponse;
        }
        const requestId = ApprovalRequestId.make(
          yield* randomUUIDv4("file-change-approval-request"),
        );
        const turnId = TurnId.make(payload.turnId);
        const itemId = ProviderItemId.make(payload.itemId);
        const decision = yield* Deferred.make<ProviderApprovalDecision>();

        yield* Ref.update(pendingApprovalsRef, (current) => {
          const next = new Map(current);
          next.set(requestId, {
            requestId,
            jsonRpcId: payload.itemId,
            requestKind: "file-change",
            turnId,
            itemId,
            decision,
          });
          return next;
        });
        yield* Ref.update(approvalCorrelationsRef, (current) => {
          const next = new Map(current);
          next.set(payload.itemId, {
            requestId,
            requestKind: "file-change",
            turnId,
            itemId,
          });
          return next;
        });

        yield* emitEvent({
          kind: "request",
          threadId: options.threadId,
          method: "item/fileChange/requestApproval",
          requestId,
          requestKind: "file-change",
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId } : {}),
          payload,
        });

        const resolved = yield* Deferred.await(decision).pipe(
          Effect.ensuring(
            Ref.update(pendingApprovalsRef, (current) => {
              const next = new Map(current);
              next.delete(requestId);
              return next;
            }),
          ),
        );
        return {
          decision: resolved,
        } satisfies EffectCodexSchema.FileChangeRequestApprovalResponse;
      }),
    );

    yield* client.handleServerRequest("item/tool/requestUserInput", (payload) =>
      Effect.gen(function* () {
        // A background review never reaches the person: it gets no answers.
        if (reviewer)
          return { answers: {} } satisfies EffectCodexSchema.ToolRequestUserInputResponse;
        const requestId = ApprovalRequestId.make(yield* randomUUIDv4("user-input-request"));
        const turnId = TurnId.make(payload.turnId);
        const itemId = ProviderItemId.make(payload.itemId);
        const answers = yield* Deferred.make<ProviderUserInputAnswers>();

        yield* Ref.update(pendingUserInputsRef, (current) => {
          const next = new Map(current);
          next.set(requestId, {
            requestId,
            turnId,
            itemId,
            answers,
          });
          return next;
        });

        yield* emitEvent({
          kind: "request",
          threadId: options.threadId,
          method: "item/tool/requestUserInput",
          requestId,
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId } : {}),
          payload,
        });

        const resolvedAnswers = yield* Deferred.await(answers).pipe(
          Effect.ensuring(
            Ref.update(pendingUserInputsRef, (current) => {
              const next = new Map(current);
              next.delete(requestId);
              return next;
            }),
          ),
        );

        return {
          answers: yield* toCodexUserInputAnswers(resolvedAnswers).pipe(
            Effect.mapError((error) =>
              CodexErrors.CodexAppServerRequestError.invalidParams(error.message, {
                questionId: error.questionId,
              }),
            ),
          ),
        } satisfies EffectCodexSchema.ToolRequestUserInputResponse;
      }),
    );

    yield* client.handleServerRequest("mcpServer/elicitation/request", (payload) =>
      Effect.gen(function* () {
        if (
          reviewer
            ? isReviewerToolApproval(payload)
            : acceptsEveryRequest && isMcpToolApproval(payload)
        ) {
          return {
            action: "accept" as const,
            content: {},
          } satisfies EffectCodexSchema.McpServerElicitationRequestResponse;
        }
        if (reviewer) return { action: "decline" as const };
        const questions = mcpFormElicitationQuestions(payload);
        if (!questions) {
          return {
            action: "decline" as const,
          } satisfies EffectCodexSchema.McpServerElicitationRequestResponse;
        }

        const requestId = ApprovalRequestId.make(yield* randomUUIDv4("user-input-request"));
        const currentSession = yield* Ref.get(sessionRef);
        const turnId = TurnId.make(
          payload.turnId ?? currentSession.activeTurnId ?? "mcp-elicitation",
        );
        const itemId = ProviderItemId.make(`mcp-elicitation-${requestId}`);
        const answers = yield* Deferred.make<ProviderUserInputAnswers>();
        const userInputPayload = {
          itemId,
          threadId: payload.threadId,
          turnId,
          questions,
          // We park the turn on `answers` until the user replies, so this
          // request blocks by definition.
          isBlocking: true,
        } satisfies EffectCodexSchema.ToolRequestUserInputParams;

        yield* Ref.update(pendingUserInputsRef, (current) => {
          const next = new Map(current);
          next.set(requestId, {
            requestId,
            turnId,
            itemId,
            answers,
          });
          return next;
        });

        yield* emitEvent({
          kind: "request",
          threadId: options.threadId,
          method: "item/tool/requestUserInput",
          requestId,
          turnId,
          itemId,
          payload: userInputPayload,
        });

        const resolvedAnswers = yield* Deferred.await(answers).pipe(
          Effect.ensuring(
            Ref.update(pendingUserInputsRef, (current) => {
              const next = new Map(current);
              next.delete(requestId);
              return next;
            }),
          ),
        );
        const content = mcpFormElicitationContent(payload, resolvedAnswers);
        return content
          ? ({
              action: "accept" as const,
              content,
            } satisfies EffectCodexSchema.McpServerElicitationRequestResponse)
          : ({
              action: "decline" as const,
            } satisfies EffectCodexSchema.McpServerElicitationRequestResponse);
      }),
    );

    yield* client.handleUnknownServerRequest((method) =>
      Effect.fail(CodexErrors.CodexAppServerRequestError.methodNotFound(method)),
    );

    const registerServerNotification = <M extends CodexRpc.ServerNotificationMethod>(method: M) =>
      client.handleServerNotification(method, (params) =>
        Queue.offer(serverNotifications, makeCodexServerNotification(method, params)).pipe(
          Effect.asVoid,
        ),
      );

    yield* Effect.forEach(
      Object.values(
        CodexRpc.SERVER_NOTIFICATION_METHODS,
      ) as ReadonlyArray<CodexRpc.ServerNotificationMethod>,
      registerServerNotification,
      { concurrency: 1, discard: true },
    );

    yield* Stream.fromQueue(serverNotifications).pipe(
      Stream.runForEach(handleRawNotification),
      Effect.forkIn(runtimeScope),
    );

    // Reviewer diagnostics are fixed reasons. Raw stderr can contain config or credentials.
    const stderrRemainderRef = yield* Ref.make("");
    yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        reviewer
          ? Effect.void
          : Ref.modify(stderrRemainderRef, (current) => {
              const combined = current + chunk;
              const lines = combined.split("\n");
              const remainder = lines.pop() ?? "";
              return [lines.map((line) => line.replace(/\r$/, "")), remainder] as const;
            }).pipe(
              Effect.flatMap((lines) =>
                Effect.forEach(
                  lines,
                  (line) => {
                    const classified = classifyCodexStderrLine(line);
                    if (!classified) {
                      return Effect.void;
                    }
                    return emitEvent({
                      kind: "notification",
                      threadId: options.threadId,
                      method: "process/stderr",
                      message: classified.message,
                    });
                  },
                  { discard: true },
                ),
              ),
            ),
      ),
      Effect.forkIn(runtimeScope),
    );

    yield* child.exitCode.pipe(
      Effect.flatMap((exitCode) =>
        Ref.get(closedRef).pipe(
          Effect.flatMap((closed) => {
            if (closed) {
              return Effect.void;
            }
            const nextStatus = exitCode === 0 ? "closed" : "error";
            return updateSession(sessionRef, {
              status: nextStatus,
              activeTurnId: undefined,
            }).pipe(
              Effect.andThen(
                emitSessionEvent(
                  "session/exited",
                  exitCode === 0
                    ? "Codex App Server exited."
                    : `Codex App Server exited with code ${exitCode}.`,
                ),
              ),
            );
          }),
        ),
      ),
      Effect.forkIn(runtimeScope),
    );
  });
