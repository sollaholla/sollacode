import {
  isVibeReviewThreadId,
  type ProviderSession,
  type ProviderTurnStartResult,
  TurnId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as CodexErrors from "effect-codex-app-server/errors";
import type * as EffectCodexSchema from "effect-codex-app-server/schema";

import { buildCodexInitializeParams } from "../CodexProvider.ts";
import {
  checkReviewerInventory,
  checkReviewerServerNamesUnchanged,
  MAX_REVIEWER_MCP_SERVERS,
  MAX_REVIEWER_MCP_STATUS_PAGES,
  checkReviewerModels,
  MAX_REVIEWER_MODELS,
  reviewerIsolationError,
  reviewerMcpServerOverrides,
  reviewerUserServerNames,
} from "./reviewerIsolation.ts";
import { stopCodexBackgroundTask } from "./backgroundTasks.ts";
import { toCodexUserInputAnswers } from "./mcpElicitation.ts";
import {
  buildTurnStartParams,
  currentProviderThreadId,
  hasConfiguredMcpServer,
  normalizeCodexModelSlug,
  openCodexThread,
  parseThreadSnapshot,
  readResumeCursorFork,
  readResumeCursorThreadId,
  updateSession,
} from "./protocolParams.ts";
import {
  ReviewerIsolationError,
  CodexSessionRuntimePendingApprovalNotFoundError,
  CodexSessionRuntimePendingUserInputNotFoundError,
  CodexSessionRuntimeThreadIdMissingError,
  decodeV2TurnStartResponse,
  isCodexAppServerRequestTimeoutError,
  type CodexSessionRuntimeShape,
  type CodexSessionRuntimeState,
} from "./types.ts";

export const createCodexSessionOperations = (
  state: CodexSessionRuntimeState,
): Effect.Effect<CodexSessionRuntimeShape> =>
  Effect.gen(function* () {
    const {
      options,
      runtimeScope,
      client,
      events,
      serverNotifications,
      sessionRef,
      pendingApprovalsRef,
      pendingUserInputsRef,
      backgroundTasks,
      providerThreadReady,
      closedRef,
      terminationHandler,
      nowIso,
      emitEvent,
      emitSessionEvent,
      settlePendingApprovals,
      settlePendingUserInputs,
    } = state;

    const reviewer = isVibeReviewThreadId(options.threadId);
    // Servers inherited from system configuration in the private home.
    let reviewerDisabledServers: ReadonlySet<string> = new Set();
    // Read raw: only the server table matters, and the rest of the user's
    // config must not be able to fail schema decoding.
    const codexCwd = options.codexCwd ?? options.cwd;
    const readReviewerConfig = client.raw
      .request("config/read", {
        cwd: codexCwd,
        includeLayers: true,
      })
      .pipe(Effect.mapError(() => reviewerIsolationError("invalid-server-config")));
    // Thread opens and status requests reload configuration and start any server
    // they find, so check the names immediately before each one.
    const checkReviewerServerNames = Effect.flatMap(readReviewerConfig, (read) =>
      checkReviewerServerNamesUnchanged(read, reviewerDisabledServers),
    );
    const listMcpServers = Effect.fn("CodexSessionRuntime.listMcpServers")(function* (
      threadId: string,
    ) {
      const data: Array<EffectCodexSchema.V2ListMcpServerStatusResponse__McpServerStatus> = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < MAX_REVIEWER_MCP_STATUS_PAGES; page++) {
        yield* checkReviewerServerNames;
        const response = yield* client
          .request("mcpServerStatus/list", {
            threadId,
            limit: MAX_REVIEWER_MCP_SERVERS,
            ...(cursor ? { cursor } : {}),
          })
          .pipe(Effect.mapError(() => reviewerIsolationError("incomplete-server-list")));
        if (
          response.data.length > MAX_REVIEWER_MCP_SERVERS ||
          data.length + response.data.length > MAX_REVIEWER_MCP_SERVERS + 1
        )
          return { data, complete: false };
        data.push(...response.data);
        if (response.nextCursor == null) return { data, complete: true };
        cursor = response.nextCursor;
        if (!cursor || cursor.length > 1024 || seen.has(cursor)) return { data, complete: false };
        seen.add(cursor);
      }
      return { data, complete: false };
    });
    const verifyReviewerTools = Effect.fn("CodexSessionRuntime.verifyReviewerTools")(function* (
      threadId: string,
    ) {
      const servers = yield* listMcpServers(threadId);
      const features = yield* client
        .request("experimentalFeature/list", { threadId, limit: 512 })
        .pipe(Effect.mapError(() => reviewerIsolationError("incomplete-feature-list")));
      yield* checkReviewerInventory(servers, features);
      if (options.reviewerCatalogIntact?.() !== true)
        return yield* reviewerIsolationError("model-catalog");
      yield* checkReviewerModels(
        yield* client.raw
          .request("model/list", {
            includeHidden: true,
            limit: MAX_REVIEWER_MODELS,
          })
          .pipe(Effect.mapError(() => reviewerIsolationError("model-catalog"))),
      );
    });
    // Models outside the reviewer catalog get Codex's fallback metadata and its
    // tools, so a review may only run one of the catalog's own models.
    const requireReviewerModel = (model: string | undefined) =>
      reviewer && (model === undefined || !(options.reviewerModels ?? []).includes(model))
        ? Effect.fail(reviewerIsolationError("model-catalog"))
        : Effect.void;
    const start = Effect.fn("CodexSessionRuntime.start")(function* () {
      yield* emitSessionEvent("session/connecting", "Starting Codex App Server session.");
      const initialized = yield* client.request("initialize", buildCodexInitializeParams()).pipe(
        Effect.tap(() => client.notify("initialized", undefined)),
        Effect.mapError((error) => (reviewer ? reviewerIsolationError("initialization") : error)),
      );

      if (state.reviewerLogin) yield* state.reviewerLogin(client, initialized.codexHome);
      const requestedModel = normalizeCodexModelSlug(options.model);
      // Keep the system-layer overrides even though the user home is excluded.
      let configOverrides: Record<string, boolean> | undefined;
      if (reviewer) {
        const names = yield* reviewerUserServerNames(yield* readReviewerConfig);
        reviewerDisabledServers = new Set(names);
        configOverrides = reviewerMcpServerOverrides(names);
      }

      const opened = yield* openCodexThread({
        configOverrides,
        beforeOpen: reviewer ? checkReviewerServerNames : undefined,
        client,
        threadId: options.threadId,
        runtimeMode: options.runtimeMode,
        cwd: codexCwd,
        requestedModel,
        serviceTier: options.serviceTier,
        autoCompactionTokenLimit: options.autoCompactionTokenLimit,
        resumeThreadId: readResumeCursorThreadId(options.resumeCursor),
        forkThread: readResumeCursorFork(options.resumeCursor),
      }).pipe(
        Effect.mapError((error) =>
          reviewer &&
          error._tag !== "ReviewerIsolationError" &&
          !isCodexAppServerRequestTimeoutError(error)
            ? reviewerIsolationError("thread-open")
            : error,
        ),
      );

      if (
        reviewer &&
        (opened.sandbox.type !== "readOnly" ||
          opened.sandbox.networkAccess ||
          opened.approvalPolicy !== "untrusted")
      ) {
        return yield* new ReviewerIsolationError({
          message: "Codex did not apply the read-only review sandbox.",
        });
      }
      const providerThreadId = opened.thread.id;
      yield* requireReviewerModel(opened.model);
      if (reviewer) yield* verifyReviewerTools(providerThreadId);
      const session = {
        ...(yield* Ref.get(sessionRef)),
        status: "ready",
        cwd: options.codexCwd === undefined ? opened.cwd : options.cwd,
        model: opened.model,
        resumeCursor: { threadId: providerThreadId },
        updatedAt: yield* nowIso,
      } satisfies ProviderSession;
      yield* Ref.set(sessionRef, session);
      yield* Deferred.succeed(providerThreadReady, providerThreadId);
      yield* emitSessionEvent("session/ready", "Codex App Server session ready.");
      return session;
    });

    const readProviderThreadId = Effect.gen(function* () {
      const providerThreadId = currentProviderThreadId(yield* Ref.get(sessionRef));
      if (!providerThreadId) {
        return yield* new CodexSessionRuntimeThreadIdMissingError({
          threadId: options.threadId,
        });
      }
      return providerThreadId;
    });

    const close = Effect.gen(function* () {
      const alreadyClosed = yield* Ref.getAndSet(closedRef, true);
      if (alreadyClosed) {
        return;
      }
      yield* settlePendingApprovals("cancel");
      yield* settlePendingUserInputs({});
      yield* updateSession(sessionRef, {
        status: "closed",
        activeTurnId: undefined,
      });
      yield* emitSessionEvent("session/closed", "Session stopped").pipe(
        Effect.catch((cause) =>
          Effect.logError("Failed to emit Codex session closed event.", { cause }),
        ),
      );
      yield* Scope.close(runtimeScope, Exit.void);
      yield* Queue.shutdown(serverNotifications);
      yield* Queue.shutdown(events);
    });

    // The transport reader dying (defect, stream failure, or EOF) is the one
    // failure mode with no process exit to observe: the child is alive but the
    // session is deaf. Without this hook the session kept reporting "running"
    // while every notification was lost and every request hung — mark it
    // errored instead so recovery treats it like any other dead session. This
    // runs inside the dying reader fiber, so it must not close the runtime
    // scope (that would await its own interruption); teardown happens on the
    // next request, which now fails fast against a terminated transport.
    yield* Ref.set(terminationHandler, (error) =>
      Effect.gen(function* () {
        if (yield* Ref.get(closedRef)) return;
        const current = yield* Ref.get(sessionRef);
        if (current.status === "closed" || current.status === "error") return;
        yield* Effect.logWarning(
          "Codex App Server transport terminated; marking session errored.",
          {
            threadId: options.threadId,
            error: error.message,
          },
        );
        yield* updateSession(sessionRef, {
          status: "error",
          activeTurnId: undefined,
        });
        yield* emitSessionEvent(
          "session/terminated",
          `Codex App Server transport terminated: ${error.message}`,
        ).pipe(Effect.ignore);
      }),
    );

    /**
     * A request timeout proves the app server has stopped servicing its stdin
     * loop while holding the pipe open, so it will never answer this request or
     * any later one. Closing the session converts a permanent silent wedge into
     * an ordinary dead session, which the caller's recovery path restarts on the
     * next attempt — otherwise every subsequent send waits out the full timeout
     * against a process that is never coming back.
     */
    const closeIfWedged = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.tapError(effect, (error) =>
        isCodexAppServerRequestTimeoutError(error)
          ? Effect.logWarning("Codex App Server stopped responding; closing session.", {
              threadId: options.threadId,
              method: error.method,
              timeoutMillis: error.timeoutMillis,
            }).pipe(Effect.andThen(Effect.ignore(close)))
          : Effect.void,
      );

    return {
      start,
      getSession: Ref.get(sessionRef),
      sendTurn: (input) =>
        Effect.gen(function* () {
          const providerThreadId = yield* readProviderThreadId;
          if (reviewer) {
            yield* verifyReviewerTools(providerThreadId);
          } else if (hasConfiguredMcpServer(options.appServerArgs)) {
            yield* client.request("config/mcpServer/reload", undefined).pipe(
              // Refreshing the catalog is best effort, but a timeout is not a
              // failed refresh — it means the app server has stopped answering,
              // so surface it instead of swallowing it and then waiting out the
              // same timeout again on turn/start.
              Effect.catch((cause) =>
                isCodexAppServerRequestTimeoutError(cause)
                  ? Effect.fail(cause)
                  : Effect.logWarning("Failed to refresh Codex MCP tool catalog before turn.", {
                      cause,
                    }),
              ),
            );
          }
          const normalizedModel = normalizeCodexModelSlug(
            input.model ?? (yield* Ref.get(sessionRef)).model,
          );
          yield* requireReviewerModel(normalizedModel);
          const params = yield* buildTurnStartParams({
            threadId: providerThreadId,
            reviewer,
            runtimeMode: options.runtimeMode,
            ...(input.input ? { prompt: input.input } : {}),
            ...(input.attachments ? { attachments: input.attachments } : {}),
            ...(normalizedModel ? { model: normalizedModel } : {}),
            ...(input.serviceTier ? { serviceTier: input.serviceTier } : {}),
            ...(input.effort ? { effort: input.effort } : {}),
            ...(input.interactionMode ? { interactionMode: input.interactionMode } : {}),
            ...(input.agentContext ? { agentContext: input.agentContext } : {}),
          });
          const rawResponse = yield* client.raw.request("turn/start", params);
          const response = yield* decodeV2TurnStartResponse(rawResponse).pipe(
            Effect.mapError((error) =>
              CodexErrors.CodexAppServerProtocolParseError.fromSchemaError(
                "decode-response-payload",
                error,
                { method: "turn/start" },
              ),
            ),
          );
          const turnId = TurnId.make(response.turn.id);
          yield* updateSession(sessionRef, {
            status: "running",
            activeTurnId: turnId,
            ...(normalizedModel ? { model: normalizedModel } : {}),
          });
          const resumedProviderThreadId = currentProviderThreadId(yield* Ref.get(sessionRef));
          return {
            threadId: options.threadId,
            turnId,
            ...(resumedProviderThreadId
              ? { resumeCursor: { threadId: resumedProviderThreadId } }
              : {}),
          } satisfies ProviderTurnStartResult;
        }).pipe(closeIfWedged),
      steerTurn: (input) =>
        Effect.gen(function* () {
          const providerThreadId = yield* readProviderThreadId;
          if (reviewer) yield* verifyReviewerTools(providerThreadId);
          const steerInput: Array<EffectCodexSchema.V2TurnSteerParams__UserInput> = [];
          if (input.input) {
            steerInput.push({ type: "text", text: input.input });
          }
          for (const attachment of input.attachments ?? []) {
            steerInput.push(attachment);
          }
          const response = yield* client.request("turn/steer", {
            threadId: providerThreadId,
            expectedTurnId: input.expectedTurnId,
            input: steerInput,
          });
          const resumedProviderThreadId = currentProviderThreadId(yield* Ref.get(sessionRef));
          return {
            threadId: options.threadId,
            turnId: TurnId.make(response.turnId),
            ...(resumedProviderThreadId
              ? { resumeCursor: { threadId: resumedProviderThreadId } }
              : {}),
          } satisfies ProviderTurnStartResult;
        }).pipe(closeIfWedged),
      stopTask: (taskId) =>
        Effect.gen(function* () {
          const rootProviderThreadId = yield* readProviderThreadId;
          yield* stopCodexBackgroundTask({
            taskId,
            rootProviderThreadId,
            tasks: backgroundTasks,
            readThread: (threadId, includeTurns) =>
              client.request("thread/read", { threadId, includeTurns }),
            interrupt: (target) => client.request("turn/interrupt", target),
          });
        }).pipe(closeIfWedged),
      interruptTurn: (turnId) =>
        Effect.gen(function* () {
          const providerThreadId = yield* readProviderThreadId;
          const session = yield* Ref.get(sessionRef);
          const effectiveTurnId = turnId ?? session.activeTurnId;
          if (!effectiveTurnId) {
            return;
          }
          yield* client.request("turn/interrupt", {
            threadId: providerThreadId,
            turnId: effectiveTurnId,
          });
        }).pipe(closeIfWedged),
      readThread: Effect.gen(function* () {
        const providerThreadId = yield* readProviderThreadId;
        const response = yield* client.request("thread/read", {
          threadId: providerThreadId,
          includeTurns: true,
        });
        return parseThreadSnapshot(response);
      }),
      rollbackThread: (numTurns) =>
        Effect.gen(function* () {
          const providerThreadId = yield* readProviderThreadId;
          const response = yield* client.request("thread/rollback", {
            threadId: providerThreadId,
            numTurns,
          });
          yield* updateSession(sessionRef, {
            status: "ready",
            activeTurnId: undefined,
          });
          return parseThreadSnapshot(response);
        }),
      respondToRequest: (requestId, decision) =>
        Effect.gen(function* () {
          const pending = (yield* Ref.get(pendingApprovalsRef)).get(requestId);
          if (!pending) {
            return yield* new CodexSessionRuntimePendingApprovalNotFoundError({
              requestId,
            });
          }
          yield* Ref.update(pendingApprovalsRef, (current) => {
            const next = new Map(current);
            next.delete(requestId);
            return next;
          });
          yield* Deferred.succeed(pending.decision, decision);
          yield* emitEvent({
            kind: "notification",
            threadId: options.threadId,
            method: "item/requestApproval/decision",
            requestId: pending.requestId,
            requestKind: pending.requestKind,
            ...(pending.turnId ? { turnId: pending.turnId } : {}),
            ...(pending.itemId ? { itemId: pending.itemId } : {}),
            payload: {
              requestId: pending.requestId,
              requestKind: pending.requestKind,
              decision,
            },
          });
        }),
      respondToUserInput: (requestId, answers) =>
        Effect.gen(function* () {
          const pending = (yield* Ref.get(pendingUserInputsRef)).get(requestId);
          if (!pending) {
            return yield* new CodexSessionRuntimePendingUserInputNotFoundError({
              requestId,
            });
          }
          const codexAnswers = yield* toCodexUserInputAnswers(answers);
          yield* Ref.update(pendingUserInputsRef, (current) => {
            const next = new Map(current);
            next.delete(requestId);
            return next;
          });
          yield* Deferred.succeed(pending.answers, answers);
          yield* emitEvent({
            kind: "notification",
            threadId: options.threadId,
            method: "item/tool/requestUserInput/answered",
            requestId: pending.requestId,
            ...(pending.turnId ? { turnId: pending.turnId } : {}),
            ...(pending.itemId ? { itemId: pending.itemId } : {}),
            payload: {
              answers: codexAnswers,
            },
          });
        }),
      events: Stream.fromQueue(events),
      close,
    } satisfies CodexSessionRuntimeShape;
  });
