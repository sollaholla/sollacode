/**
 * Session startup, MCP registration, resume/fork/create resolution, and event
 * pump activation for the OpenCode provider adapter.
 *
 * @module opencodeAdapter/sessionStartup
 */
import type { ProviderSession } from "@t3tools/contracts";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";

import * as McpProviderSession from "../../../mcp/McpProviderSession.ts";
import {
  DEFAULT_CALL_TIMEOUT_MS,
  MAX_TOOL_CALL_TIMEOUT_MS,
  toolCallLimitHeaders,
} from "../../../mcp/toolWaits.ts";
import {
  buildOpenCodePermissionRules,
  OpenCodeRuntimeError,
  runOpenCodeSdk,
} from "../../opencodeRuntime.ts";
import { type OpenCodeAdapterShape } from "../../Services/OpenCodeAdapter.ts";
import {
  isOpenCodeNotFound,
  OPENCODE_RESUME_VERSION,
  type OpenCodeSessionContext,
  parseOpenCodeResume,
  PROVIDER,
  toProcessError,
} from "./messageHelpers.ts";
import { nowIso, type OpenCodeAdapterRuntime, stopOpenCodeContext } from "./sessionRuntime.ts";
import { type OpenCodeStreamEventHandlers } from "./streamEventHandlers.ts";

/** Long enough to answer; a server that says nothing counts as an unknown version. */
const OPENCODE_HEALTH_TIMEOUT = "5 seconds";
/** OpenCode's own limit on connecting to an MCP server when its config names none. */
const OPENCODE_MCP_ADD_TIMEOUT = "30 seconds";

/**
 * Whether this OpenCode applies `timeout` to the tool calls of a server added
 * at runtime. Up to 1.15.10 it read the timeout only from its config file, and
 * 2.x has not been checked. Either way the client then keeps the MCP default.
 */
const honoursAddedServerTimeout = (version: string | undefined): boolean =>
  version !== undefined &&
  parseSemver(version)?.major === 1 &&
  compareSemverVersions(version, "1.15.11") >= 0;

export function makeOpenCodeSessionStartup(
  runtime: OpenCodeAdapterRuntime,
  streamHandlers: OpenCodeStreamEventHandlers,
) {
  const {
    openCodeSettings,
    options,
    boundInstanceId,
    serverConfig,
    openCodeRuntime,
    sameDirectory,
    sessions,
    buildEventBase,
    emit,
    emitSessionUsage,
  } = runtime;
  const { startEventPump } = streamHandlers;

  const startSession: OpenCodeAdapterShape["startSession"] = Effect.fn("startSession")(
    function* (input) {
      const binaryPath = openCodeSettings.binaryPath;
      const serverUrl = openCodeSettings.serverUrl;
      const serverPassword = openCodeSettings.serverPassword;
      const directory = input.cwd ?? serverConfig.cwd;
      const resumeState = parseOpenCodeResume(input.resumeCursor);
      const resumeSessionId = resumeState?.sessionId;
      const existing = sessions.get(input.threadId);
      if (existing) {
        yield* stopOpenCodeContext(existing);
        sessions.delete(input.threadId);
      }

      const started = yield* Effect.gen(function* () {
        const sessionScope = yield* Scope.make();
        const startedExit = yield* Effect.exit(
          Effect.gen(function* () {
            // The runtime binds the server's lifetime to the Scope.Scope
            // we provide below — closing `sessionScope` kills the child
            // process automatically. No manual `server.close()` needed.
            const server = yield* openCodeRuntime.connectToOpenCodeServer({
              binaryPath,
              serverUrl,
              ...(options?.environment ? { environment: options.environment } : {}),
              sollaThreadId: input.threadId,
              ...(input.scratchDir ? { sollaScratchDir: input.scratchDir } : {}),
            });
            const client = openCodeRuntime.createOpenCodeSdkClient({
              baseUrl: server.url,
              directory,
              ...(server.external && serverPassword ? { serverPassword } : {}),
            });
            const mcpSession = McpProviderSession.readMcpProviderSession(input.threadId);
            if (mcpSession && !server.external) {
              const version = yield* runOpenCodeSdk("global.health", () =>
                client.global.health(),
              ).pipe(
                Effect.map((response) => response.data?.version),
                Effect.timeout(OPENCODE_HEALTH_TIMEOUT),
                Effect.orElseSucceed(() => undefined),
              );
              const raisesLimit = honoursAddedServerTimeout(version);
              const added = yield* runOpenCodeSdk("mcp.add", () =>
                client.mcp.add({
                  name: "t3-code",
                  config: {
                    type: "remote",
                    url: mcpSession.endpoint,
                    headers: {
                      Authorization: mcpSession.authorizationHeader,
                      ...toolCallLimitHeaders(
                        raisesLimit
                          ? { usualMs: DEFAULT_CALL_TIMEOUT_MS }
                          : { limitMs: DEFAULT_CALL_TIMEOUT_MS },
                      ),
                    },
                    oauth: false,
                    ...(raisesLimit ? { timeout: MAX_TOOL_CALL_TIMEOUT_MS } : {}),
                  },
                }),
              ).pipe(Effect.timeoutOption(OPENCODE_MCP_ADD_TIMEOUT));
              // `timeout` is OpenCode's limit on connecting too, and must not hold up the session.
              if (Option.isNone(added))
                yield* Effect.logWarning("opencode.mcp.add-timed-out", {
                  threadId: input.threadId,
                });
            }
            // Resume: re-adopt the session named by the durable cursor —
            // OpenCode scopes history by session id. The probe recovers only
            // a confirmed not-found (start fresh); transport/auth/server
            // errors propagate instead of masking as a new empty session.
            const resolved = yield* Effect.gen(function* () {
              const adopted = resumeSessionId
                ? yield* runOpenCodeSdk("session.get", () =>
                    client.session.get({ sessionID: resumeSessionId }),
                  ).pipe(
                    Effect.map((response) => response.data),
                    Effect.catchIf(
                      (cause) => isOpenCodeNotFound(cause),
                      () => Effect.void,
                    ),
                  )
                : undefined;

              // Reuse in place only when the session still matches the
              // requested cwd; on a cwd change it is forked below instead.
              const reusable =
                adopted &&
                resumeState?.fork !== true &&
                (!adopted.directory || (yield* sameDirectory(adopted.directory, directory)))
                  ? adopted
                  : undefined;

              if (reusable) {
                // Resume skips `session.create`, so re-assert the ruleset —
                // a runtime-mode change would otherwise leave the session on
                // its original permissions.
                yield* runOpenCodeSdk("session.update", () =>
                  client.session.update({
                    sessionID: reusable.id,
                    permission: buildOpenCodePermissionRules(input.runtimeMode),
                  }),
                );
                return { openCodeSession: reusable, created: false };
              }

              // Explicit conversation forks and sessions moved into a
              // different cwd both need a new upstream session carrying the
              // original history.
              if (adopted) {
                yield* Effect.logInfo(
                  resumeState?.fork === true
                    ? `Forking OpenCode session '${adopted.id}' into a new independent conversation.`
                    : `OpenCode session '${adopted.id}' was created under a different working directory; forking into '${directory}' to preserve conversation history.`,
                );
                const forkedSession = yield* runOpenCodeSdk("session.fork", () =>
                  client.session.fork({ sessionID: adopted.id, directory }),
                );
                const forked = forkedSession.data;
                if (!forked) {
                  return yield* new OpenCodeRuntimeError({
                    operation: "session.fork",
                    detail: "OpenCode session.fork returned no session payload.",
                  });
                }
                yield* runOpenCodeSdk("session.update", () =>
                  client.session.update({
                    sessionID: forked.id,
                    permission: buildOpenCodePermissionRules(input.runtimeMode),
                  }),
                );
                return { openCodeSession: forked, created: true };
              }

              if (resumeSessionId) {
                yield* Effect.logWarning(
                  `OpenCode session '${resumeSessionId}' no longer exists; starting a fresh session.`,
                );
              }
              const createdSession = yield* runOpenCodeSdk("session.create", () =>
                client.session.create({
                  permission: buildOpenCodePermissionRules(input.runtimeMode),
                }),
              );
              if (!createdSession.data) {
                return yield* new OpenCodeRuntimeError({
                  operation: "session.create",
                  detail: "OpenCode session.create returned no session payload.",
                });
              }
              return { openCodeSession: createdSession.data, created: true };
            });

            return {
              sessionScope,
              server,
              client,
              openCodeSession: resolved.openCodeSession,
              created: resolved.created,
            };
          }).pipe(Effect.provideService(Scope.Scope, sessionScope)),
        );
        if (Exit.isFailure(startedExit)) {
          yield* Scope.close(sessionScope, Exit.void).pipe(Effect.ignore);
          return yield* toProcessError(input.threadId, Cause.squash(startedExit.cause));
        }
        return startedExit.value;
      });

      // Guard against a concurrent startSession call that may have raced
      // and already inserted a session while we were awaiting async work.
      const raceWinner = sessions.get(input.threadId);
      if (raceWinner) {
        // Another call won the race — clean up. Only abort the remote
        // session if we created it here; a resumed one is shared upstream
        // state the winner is now using.
        if (started.created) {
          yield* runOpenCodeSdk("session.abort", () =>
            started.client.session.abort({
              sessionID: started.openCodeSession.id,
            }),
          ).pipe(Effect.ignore);
        }
        yield* Scope.close(started.sessionScope, Exit.void).pipe(Effect.ignore);
        return raceWinner.session;
      }

      const createdAt = yield* nowIso;
      const session: ProviderSession = {
        provider: PROVIDER,
        providerInstanceId: boundInstanceId,
        status: "ready",
        runtimeMode: input.runtimeMode,
        cwd: directory,
        ...(input.modelSelection ? { model: input.modelSelection.model } : {}),
        threadId: input.threadId,
        // ProviderService persists this cursor and feeds it back into
        // `startSession` after the in-memory session is lost (reaper /
        // restart), so follow-ups continue the same conversation (#3604).
        resumeCursor: {
          schemaVersion: OPENCODE_RESUME_VERSION,
          sessionId: started.openCodeSession.id,
        },
        createdAt,
        updatedAt: createdAt,
      };

      const context: OpenCodeSessionContext = {
        session,
        client: started.client,
        server: started.server,
        directory,
        openCodeSessionId: started.openCodeSession.id,
        pendingPermissions: new Map(),
        pendingQuestions: new Map(),
        partById: new Map(),
        emittedTextByPartId: new Map(),
        messageRoleById: new Map(),
        completedAssistantPartIds: new Set(),
        turns: [],
        childSessionTaskIds: new Map(),
        childTaskTitleById: new Map(),
        emittedTodoPlanCallIds: new Set(),
        consecutiveEmptyStepsBySession: new Map(),
        countedEmptyStepMessageIds: new Set(),
        activeTurnId: undefined,
        lastUsageMessage: undefined,
        sessionUsage: undefined,
        interruptedTurnId: undefined,
        interruptingTurnId: undefined,
        activeAgent: undefined,
        activeVariant: undefined,
        stopped: yield* Ref.make(false),
        sessionScope: started.sessionScope,
      };
      sessions.set(input.threadId, context);
      yield* startEventPump(context);

      yield* emit({
        ...(yield* buildEventBase({ threadId: input.threadId })),
        type: "session.started",
        payload: {
          message: "OpenCode session started",
        },
      });
      yield* emit({
        ...(yield* buildEventBase({ threadId: input.threadId })),
        type: "thread.started",
        payload: {
          providerThreadId: started.openCodeSession.id,
        },
      });
      yield* emitSessionUsage(context, started.openCodeSession);

      return session;
    },
  );

  return {
    startSession,
  };
}

export type OpenCodeSessionStartup = ReturnType<typeof makeOpenCodeSessionStartup>;
