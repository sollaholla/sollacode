/**
 * Session startup, runtime construction, and resilient event-pump wiring for
 * the Codex provider adapter.
 *
 * @module codexAdapter/sessionStartup
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/unstable/process";

import { isVibeReviewThreadId } from "@t3tools/contracts";
import { reviewRuntimeMode } from "../../../vibe/reviewerPolicy.ts";
import { scrubServerProcessEnv } from "@t3tools/shared/processEnv";
import { getCodexServiceTierOptionValue } from "../../../codexModelOptions.ts";
import * as McpProviderSession from "../../../mcp/McpProviderSession.ts";
import { makeCodexTurnUsageTracker } from "../../codexTurnUsage.ts";
import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterValidationError,
} from "../../Errors.ts";
import { type CodexAdapterShape } from "../../Services/CodexAdapter.ts";
import { resolveCodexLaunchArgs } from "../codexLaunchArgs.ts";
import {
  makeCodexSessionRuntime,
  resolveCodexAutoCompactionTokenLimit,
  type CodexSessionRuntimeOptions,
} from "../CodexSessionRuntime.ts";
import { withCodexTurnUsage } from "./eventHelpers.ts";
import { reviewerAppServerArgs } from "../codexSessionRuntime/reviewerIsolation.ts";
import {
  defaultReviewWorkingDirectory,
  prepareReviewWorkingDirectory,
} from "./reviewWorkingDirectory.ts";
import {
  codexHomeFor,
  reviewerCatalogIntact,
  writeReviewerModelCatalog,
} from "./reviewerModelCatalog.ts";
import { mapToRuntimeEvents } from "./eventTranslation.ts";
import {
  type CodexAdapterRuntime,
  isCodexAppServerRequestTimeoutError,
  isCodexResumeCursorSchema,
  PROVIDER,
} from "./sessionRuntime.ts";

export function makeCodexSessionStartup(runtime: CodexAdapterRuntime) {
  const {
    codexConfig,
    options,
    boundInstanceId,
    childProcessSpawner,
    crypto,
    runtimeEventQueue,
    sessions,
    writeNativeEvent,
    stopSessionInternal,
  } = runtime;

  const startSession: CodexAdapterShape["startSession"] = (input) =>
    Effect.scoped(
      Effect.gen(function* () {
        if (input.provider !== undefined && input.provider !== PROVIDER) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: `Expected provider '${PROVIDER}' but received '${input.provider}'.`,
          });
        }

        const existing = sessions.get(input.threadId);
        if (existing && !existing.stopped) {
          yield* Effect.suspend(() => stopSessionInternal(existing));
        }

        const serviceTier =
          input.modelSelection?.instanceId === boundInstanceId
            ? getCodexServiceTierOptionValue(input.modelSelection)
            : undefined;
        const autoCompactionTokenLimit = resolveCodexAutoCompactionTokenLimit(
          input.autoCompactionThresholdPercentage,
        );
        const mcpSession = McpProviderSession.readMcpProviderSession(input.threadId);
        const reviewer = isVibeReviewThreadId(input.threadId);
        if (reviewer && !mcpSession) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: "Background review requires a scoped Solla tool session.",
          });
        }
        // Codex reads `.codex/config.toml` from its working directory and its
        // ancestors, and the reviewed checkout is builder-controlled, so a
        // review runs Codex in an empty directory with no checkout above it.
        // Anything found there, or a directory inside the checkout, is refused.
        const reviewDirectory = options?.reviewWorkingDirectory ?? defaultReviewWorkingDirectory();
        const codexCwd = reviewer
          ? prepareReviewWorkingDirectory(reviewDirectory, input.cwd ?? process.cwd())
          : undefined;
        if (reviewer && codexCwd === undefined) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: "Background review requires a private, empty Codex working directory.",
          });
        }
        const environment = options?.environment ?? scrubServerProcessEnv(process.env);
        // Built from Codex's own cached catalog, minus the fields that add
        // delegation and messaging tools. Without one the review cannot start.
        const modelCatalog = reviewer
          ? writeReviewerModelCatalog(
              codexHomeFor(codexConfig.homePath, environment),
              reviewDirectory + "-models",
              yield* Clock.currentTimeMillis,
            )
          : undefined;
        if (reviewer && modelCatalog === undefined) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue:
              "Background review needs Codex's cached model catalog. Open any Codex chat once so Codex refreshes it, then retry.",
          });
        }
        const runtimeInput: CodexSessionRuntimeOptions = {
          threadId: input.threadId,
          ...(codexCwd ? { codexCwd } : {}),
          ...(modelCatalog
            ? {
                reviewerModels: modelCatalog.models,
                reviewerCatalogIntact: () => reviewerCatalogIntact(modelCatalog),
              }
            : {}),
          providerInstanceId: boundInstanceId,
          cwd: input.cwd ?? process.cwd(),
          binaryPath: codexConfig.binaryPath,
          launchArgs: reviewer
            ? ""
            : resolveCodexLaunchArgs(codexConfig.launchArgs, options?.environment),
          ...(options?.environment ? { environment: options.environment } : {}),
          ...(codexConfig.homePath ? { homePath: codexConfig.homePath } : {}),
          ...(isCodexResumeCursorSchema(input.resumeCursor)
            ? { resumeCursor: input.resumeCursor }
            : {}),
          runtimeMode: reviewRuntimeMode(input.threadId, input.runtimeMode),
          ...(input.modelSelection?.instanceId === boundInstanceId
            ? { model: input.modelSelection.model }
            : {}),
          ...(serviceTier ? { serviceTier } : {}),
          ...(autoCompactionTokenLimit !== undefined ? { autoCompactionTokenLimit } : {}),
          ...(mcpSession
            ? {
                environment: {
                  ...environment,
                  T3_MCP_BEARER_TOKEN: mcpSession.authorizationHeader.replace(/^Bearer\s+/, ""),
                },
                appServerArgs: modelCatalog
                  ? reviewerAppServerArgs(mcpSession.endpoint, modelCatalog.path)
                  : [
                      "-c",
                      `mcp_servers.t3-code.url=${mcpSession.endpoint}`,
                      "-c",
                      'mcp_servers.t3-code.bearer_token_env_var="T3_MCP_BEARER_TOKEN"',
                    ],
              }
            : {}),
        };
        const sessionScope = yield* Scope.make("sequential");
        let sessionScopeTransferred = false;
        yield* Effect.addFinalizer(() =>
          sessionScopeTransferred ? Effect.void : Scope.close(sessionScope, Exit.void),
        );
        const createRuntime = options?.makeRuntime ?? makeCodexSessionRuntime;
        const sessionRuntime = yield* createRuntime(runtimeInput).pipe(
          Effect.provideService(Scope.Scope, sessionScope),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
          Effect.provideService(Crypto.Crypto, crypto),
          Effect.mapError(
            (cause) =>
              new ProviderAdapterProcessError({
                provider: PROVIDER,
                threadId: input.threadId,
                detail: cause.message,
                cause,
              }),
          ),
        );

        let startAccepted = false;
        const turnUsage = makeCodexTurnUsageTracker();
        const eventFiber = yield* Stream.runForEach(
          sessionRuntime.events,
          (event) =>
            Effect.gen(function* () {
              yield* writeNativeEvent(event);
              // A failed resume may close its temporary process before the
              // fresh fallback starts. That exit is not a live thread exit.
              if (
                !startAccepted &&
                (event.method === "session/closed" || event.method === "session/exited")
              )
                return;
              const runtimeEvents = withCodexTurnUsage(
                turnUsage,
                event,
                mapToRuntimeEvents(event, event.threadId),
              );
              if (runtimeEvents.length === 0) {
                yield* Effect.logDebug("ignoring unhandled Codex provider event", {
                  method: event.method,
                  threadId: event.threadId,
                  turnId: event.turnId,
                  itemId: event.itemId,
                });
                return;
              }
              yield* Queue.offerAll(runtimeEventQueue, runtimeEvents);
            }).pipe(
              // This pump is the only route from the session to projections and
              // logs. If one malformed event were allowed to kill it, the thread
              // would go silently deaf while the provider kept working — drop the
              // event loudly and keep pumping instead.
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.logError("codex.session.event-pump.event-failed", {
                      threadId: event.threadId,
                      method: event.method,
                      cause: Cause.pretty(cause),
                    }),
              ),
            ),
          // The pump must outlive whichever fiber happened to call
          // startSession: turn delivery obligations run in short-lived
          // executor fibers, and a child fork dies with its parent — leaving
          // the session deaf (requests still succeed, but no runtime event
          // ever reaches ingestion again). Fork into the session scope so the
          // pump lives exactly as long as the session.
        ).pipe(Effect.forkIn(sessionScope));

        const started = yield* sessionRuntime.start().pipe(
          Effect.mapError((cause) =>
            isCodexAppServerRequestTimeoutError(cause)
              ? new ProviderAdapterRequestError({
                  provider: PROVIDER,
                  method: cause.method,
                  detail: cause.message,
                  failureKind: "local-control-timeout",
                  cause,
                })
              : new ProviderAdapterProcessError({
                  provider: PROVIDER,
                  threadId: input.threadId,
                  detail: cause.message,
                  cause,
                }),
          ),
          Effect.onError(() =>
            sessionRuntime.close.pipe(
              Effect.andThen(Effect.ignore(Scope.close(sessionScope, Exit.void))),
              Effect.andThen(Fiber.interrupt(eventFiber)),
              Effect.ignore,
            ),
          ),
        );

        startAccepted = true;
        sessions.set(input.threadId, {
          threadId: input.threadId,
          scope: sessionScope,
          runtime: sessionRuntime,
          eventFiber,
          stopped: false,
        });
        sessionScopeTransferred = true;

        return started;
      }),
    );

  return {
    startSession,
  };
}

export type CodexSessionStartup = ReturnType<typeof makeCodexSessionStartup>;
