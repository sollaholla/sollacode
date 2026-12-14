import {
  type ApprovalRequestId,
  EventId,
  isVibeReviewThreadId,
  type ProviderApprovalDecision,
  type ProviderEvent,
  type ProviderSession,
  type ProviderUserInputAnswers,
} from "@t3tools/contracts";
import { scrubServerProcessEnv } from "@t3tools/shared/processEnv";
import { ownedCommand } from "../../vibe/processHost.ts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexErrors from "effect-codex-app-server/errors";

import { expandHomePath } from "../../pathExpansion.ts";
import { SOLLA_THREAD_ENV } from "../sollaThreadTag.ts";
import type { CodexBackgroundTask } from "./CodexSubagentRouting.ts";
import { codexSessionAppServerArgs } from "./codexLaunchArgs.ts";
import { registerCodexSessionHandlers } from "./codexSessionRuntime/serverHandlers.ts";
import { createCodexSessionOperations } from "./codexSessionRuntime/sessionOperations.ts";
import { prepareReviewerHome } from "./codexSessionRuntime/reviewerHome.ts";
import {
  REVIEWER_MAX_INCOMING_MESSAGE_LENGTH,
  REVIEWER_DISCOVERY_LIMIT,
} from "./codexSessionRuntime/reviewerIsolation.ts";
import {
  PROVIDER,
  type ReviewerIsolationError,
  type ApprovalCorrelation,
  type CodexServerNotification,
  type CodexSessionRuntimeOptions,
  type CodexSessionRuntimeShape,
  type CodexSessionRuntimeState,
  type PendingApproval,
  type PendingUserInput,
} from "./codexSessionRuntime/types.ts";

export {
  codexBackgroundImageViewEvent,
  hydrateCodexBackgroundTaskMetadata,
  stopCodexBackgroundTask,
} from "./codexSessionRuntime/backgroundTasks.ts";
export {
  isMcpToolApproval,
  mcpFormElicitationContent,
  mcpFormElicitationQuestions,
} from "./codexSessionRuntime/mcpElicitation.ts";
export {
  buildTurnStartParams,
  hasConfiguredMcpServer,
  isRecoverableThreadResumeError,
  openCodexThread,
  resolveCodexAutoCompactionTokenLimit,
} from "./codexSessionRuntime/protocolParams.ts";
export {
  CODEX_EFFECTIVE_CONTEXT_WINDOW_TOKENS,
  CodexBackgroundTaskNotRunningError,
  CodexResumeCursorSchema,
  CodexSessionRuntimeInvalidUserInputAnswersError,
  CodexSessionRuntimePendingApprovalNotFoundError,
  CodexSessionRuntimePendingUserInputNotFoundError,
  CodexSessionRuntimeThreadIdMissingError,
  type CodexResumeCursor,
  type CodexSessionRuntimeError,
  type CodexSessionRuntimeOptions,
  type CodexSessionRuntimeSendTurnInput,
  type CodexSessionRuntimeShape,
  type CodexThreadSnapshot,
  type CodexThreadTurnSnapshot,
  type CodexTurnStartParamsWithCollaborationMode,
} from "./codexSessionRuntime/types.ts";

const CODEX_APP_SERVER_FORCE_KILL_AFTER = "2 seconds" as const;
/**
 * Ceiling on how long we wait for the app server to answer a request.
 *
 * Every method we call is control plane and normally answers in milliseconds —
 * `turn/start` returns once the prompt is accepted, long before the turn ends —
 * so this only ever fires when the app server has stopped servicing its stdin
 * loop while keeping the pipe open. Without it a wedged app server swallows
 * sends and interrupts forever: the message is persisted, never delivered, and
 * the UI has nothing to report but "waiting for the CLI". Generous enough that
 * a merely busy app server is never mistaken for a wedged one.
 */
const CODEX_APP_SERVER_REQUEST_TIMEOUT = "90 seconds" as const;

export const makeCodexSessionRuntime = (
  options: CodexSessionRuntimeOptions,
): Effect.Effect<
  CodexSessionRuntimeShape,
  CodexErrors.CodexAppServerError | ReviewerIsolationError,
  ChildProcessSpawner.ChildProcessSpawner | Crypto.Crypto | Scope.Scope
> =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const runtimeScope = yield* Scope.Scope;
    const crypto = yield* Crypto.Crypto;
    const events = yield* Queue.unbounded<ProviderEvent>();
    const pendingApprovalsRef = yield* Ref.make(new Map<ApprovalRequestId, PendingApproval>());
    const approvalCorrelationsRef = yield* Ref.make(new Map<string, ApprovalCorrelation>());
    const pendingUserInputsRef = yield* Ref.make(new Map<ApprovalRequestId, PendingUserInput>());
    const backgroundTasks = new Map<string, CodexBackgroundTask>();
    const providerThreadReady = yield* Deferred.make<string>();
    const closedRef = yield* Ref.make(false);

    // `~` is not shell-expanded when env vars are set via
    // `child_process.spawn`; `expandHomePath` lets a configured
    // `CODEX_HOME=~/.codex_work` reach codex as an absolute path.
    const resolvedHomePath = options.homePath ? expandHomePath(options.homePath) : undefined;
    const env: NodeJS.ProcessEnv = {
      ...(options.environment ?? scrubServerProcessEnv(process.env)),
      ...(resolvedHomePath ? { CODEX_HOME: resolvedHomePath } : {}),
      // Inherited by the servers Codex starts, so they can be traced to this chat.
      [SOLLA_THREAD_ENV]: options.threadId,
    };
    const review = isVibeReviewThreadId(options.threadId)
      ? yield* prepareReviewerHome(options, env)
      : undefined;
    if (review) {
      // Windows environment names are case insensitive.
      for (const key of Object.keys(env)) {
        if (
          ["CODEX_HOME", "CODEX_SQLITE_HOME", "OPENAI_API_KEY", "CODEX_API_KEY"].includes(
            key.toUpperCase(),
          )
        )
          delete env[key];
      }
      env.CODEX_HOME = review.home;
    }
    const appServerArgs = codexSessionAppServerArgs(options.appServerArgs, options.launchArgs);
    const resolvedLaunch = yield* resolveSpawnCommand(options.binaryPath, appServerArgs, {
      env,
      extendEnv: false,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new CodexErrors.CodexAppServerSpawnError({
            command: `${options.binaryPath} app-server`,
            cause,
          }),
      ),
    );
    const spawnCommand = ownedCommand(resolvedLaunch, env);
    const child = yield* spawner
      .spawn(
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          cwd: options.codexCwd ?? options.cwd,
          env,
          extendEnv: false,
          forceKillAfter: CODEX_APP_SERVER_FORCE_KILL_AFTER,
          shell: spawnCommand.shell,
        }),
      )
      .pipe(
        Effect.provideService(Scope.Scope, runtimeScope),
        Effect.mapError(
          (cause) =>
            new CodexErrors.CodexAppServerSpawnError({
              command: `${options.binaryPath} app-server`,
              cause,
            }),
        ),
      );

    // Filled in below once the session pieces (sessionRef, emitters, closedRef)
    // exist; the client needs the callback at construction time.
    const terminationHandler = yield* Ref.make<
      (error: CodexErrors.CodexAppServerError) => Effect.Effect<void>
    >(() => Effect.void);
    const clientContext = yield* CodexClient.layerChildProcess(child, {
      requestTimeout: CODEX_APP_SERVER_REQUEST_TIMEOUT,
      // A review thread reads configuration a builder can influence; refuse to
      // buffer an unbounded message from it.
      ...(review
        ? {
            maxIncomingMessageLength: REVIEWER_MAX_INCOMING_MESSAGE_LENGTH,
            maxConfigReadLength: REVIEWER_DISCOVERY_LIMIT,
          }
        : {}),
      onTermination: (error) =>
        Ref.get(terminationHandler).pipe(
          Effect.flatMap((handle) => handle(error)),
          Effect.catchCause((cause) =>
            Effect.logError("Codex transport termination handler failed.", {
              threadId: options.threadId,
              cause: Cause.pretty(cause),
            }),
          ),
        ),
    }).pipe(Layer.build, Effect.provideService(Scope.Scope, runtimeScope));
    const client = yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
      Effect.provide(clientContext),
    );
    const serverNotifications = yield* Queue.unbounded<CodexServerNotification>();
    const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
    const randomUUIDv4 = (purpose: CodexErrors.CodexAppServerIdentifierPurpose) =>
      crypto.randomUUIDv4.pipe(
        Effect.mapError(
          (cause) =>
            new CodexErrors.CodexAppServerIdentifierGenerationError({
              purpose,
              cause,
            }),
        ),
      );

    const sessionCreatedAt = yield* nowIso;
    const initialSession = {
      provider: PROVIDER,
      ...(options.providerInstanceId ? { providerInstanceId: options.providerInstanceId } : {}),
      status: "connecting",
      runtimeMode: options.runtimeMode,
      cwd: options.cwd,
      ...(options.model ? { model: options.model } : {}),
      threadId: options.threadId,
      ...(options.resumeCursor !== undefined ? { resumeCursor: options.resumeCursor } : {}),
      createdAt: sessionCreatedAt,
      updatedAt: sessionCreatedAt,
    } satisfies ProviderSession;
    const sessionRef = yield* Ref.make<ProviderSession>(initialSession);
    const offerEvent = (event: ProviderEvent) => Queue.offer(events, event).pipe(Effect.asVoid);

    const emitEvent = (event: Omit<ProviderEvent, "id" | "provider" | "createdAt">) =>
      Effect.gen(function* () {
        const id = yield* randomUUIDv4("provider-event");
        return yield* offerEvent({
          id: EventId.make(id),
          provider: PROVIDER,
          ...(options.providerInstanceId ? { providerInstanceId: options.providerInstanceId } : {}),
          createdAt: yield* nowIso,
          ...event,
        });
      });
    const emitSessionEvent = (method: string, message: string) =>
      emitEvent({
        kind: "session",
        threadId: options.threadId,
        method,
        message,
      });

    const settlePendingApprovals = (decision: ProviderApprovalDecision) =>
      Ref.get(pendingApprovalsRef).pipe(
        Effect.flatMap((pendingApprovals) =>
          Effect.forEach(
            Array.from(pendingApprovals.values()),
            (pendingApproval) =>
              Deferred.succeed(pendingApproval.decision, decision).pipe(Effect.ignore),
            { discard: true },
          ),
        ),
      );

    const settlePendingUserInputs = (answers: ProviderUserInputAnswers) =>
      Ref.get(pendingUserInputsRef).pipe(
        Effect.flatMap((pendingUserInputs) =>
          Effect.forEach(
            Array.from(pendingUserInputs.values()),
            (pendingUserInput) =>
              Deferred.succeed(pendingUserInput.answers, answers).pipe(Effect.ignore),
            { discard: true },
          ),
        ),
      );

    const state: CodexSessionRuntimeState = {
      options,
      reviewerLogin: review?.login,
      runtimeScope,
      child,
      client,
      events,
      serverNotifications,
      sessionRef,
      pendingApprovalsRef,
      approvalCorrelationsRef,
      pendingUserInputsRef,
      backgroundTasks,
      providerThreadReady,
      closedRef,
      terminationHandler,
      nowIso,
      randomUUIDv4,
      emitEvent,
      emitSessionEvent,
      settlePendingApprovals,
      settlePendingUserInputs,
    };

    yield* registerCodexSessionHandlers(state);
    return yield* createCodexSessionOperations(state);
  });
