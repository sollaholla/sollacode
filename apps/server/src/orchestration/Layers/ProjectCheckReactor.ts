/**
 * ProjectCheckReactor - enforces a project's "Check before finishing" action
 * for every provider that does not run Claude's native Stop hook.
 *
 * Watches canonical runtime events for `file_change` tool items. When a
 * non-Claude turn completes cleanly after editing files, the check runs on its
 * own per-thread fiber (never blocking runtime ingestion). A failing check logs
 * a work-log warning and dispatches a follow-up turn with the command output so
 * the agent keeps working until it passes (or gives up after the attempt cap).
 */
import {
  CommandId,
  EventId,
  type ProviderRuntimeEvent,
  type ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { projectCheckMessageId } from "@t3tools/shared/projectCheck";
import {
  checkProjectScript,
  projectScriptCwd,
  projectScriptRuntimeEnv,
} from "@t3tools/shared/projectScripts";
import * as Cause from "effect/Cause";
import { getProviderOrchestrationCapabilities } from "../../provider/providerCapabilities.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import {
  makeProjectCheckGate,
  PROJECT_CHECK_FAILED_WORKLOG_SUMMARY,
  ProjectCheckStore,
  runProjectCheck,
  type ProjectCheck,
} from "../../provider/projectCheckHook.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { isAwaitingPersonDecision } from "../agentModeContinuation.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import {
  ProjectCheckReactor,
  type ProjectCheckReactorShape,
} from "../Services/ProjectCheckReactor.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { sharedBackendThreadCheck } from "../../provider/sharedBackend/SharedBackendPoolManager.ts";

interface ThreadGateEntry {
  readonly signature: string;
  readonly gate: ReturnType<typeof makeProjectCheckGate>;
}

interface ActiveCheckRun {
  readonly controller: AbortController;
  readonly fiber: Fiber.Fiber<void, never>;
}

const checkSignature = (check: ProjectCheck): string =>
  `${check.name}\0${check.command}\0${check.cwd}`;

export const makeProjectCheckReactor = (options?: { readonly runCheck?: typeof runProjectCheck }) =>
  Effect.gen(function* () {
    const providerService = yield* ProviderService;
    const engine = yield* OrchestrationEngineService;
    const snapshotQuery = yield* Effect.serviceOption(ProjectionSnapshotQuery);
    const projectCheckStore = Option.getOrUndefined(yield* Effect.serviceOption(ProjectCheckStore));
    const isSharedBackendThread = yield* sharedBackendThreadCheck;
    const runCheck = options?.runCheck ?? runProjectCheck;

    const editedThreads = new Set<ThreadId>();
    const pendingCheckFollowUpThreads = new Set<ThreadId>();
    const gatesByThread = new Map<ThreadId, ThreadGateEntry>();
    const activeRunsByThread = new Map<ThreadId, ActiveCheckRun>();
    const inFlightFibers = new Set<Fiber.Fiber<void, never>>();

    const cancelActiveRun = (threadId: ThreadId) => {
      const current = activeRunsByThread.get(threadId);
      if (!current) return;
      current.controller.abort();
      activeRunsByThread.delete(threadId);
    };

    const resetThreadState = (threadId: ThreadId) => {
      cancelActiveRun(threadId);
      editedThreads.delete(threadId);
      pendingCheckFollowUpThreads.delete(threadId);
      gatesByThread.delete(threadId);
    };

    const resolveCheckForThread = Effect.fn("ProjectCheckReactor.resolveCheckForThread")(function* (
      threadId: ThreadId,
    ) {
      if (Option.isNone(snapshotQuery)) {
        return { shell: null, check: projectCheckStore?.read(threadId) ?? null };
      }
      const shell = Option.getOrUndefined(yield* snapshotQuery.value.getThreadShellById(threadId));
      if (
        !shell ||
        shell.archivedAt !== null ||
        shell.isSideChat ||
        isAwaitingPersonDecision(shell)
      ) {
        return { shell: null, check: null };
      }
      const project = Option.getOrUndefined(
        yield* snapshotQuery.value.getProjectShellById(shell.projectId),
      );
      if (!project) return { shell, check: null };
      const script = checkProjectScript(project.scripts, project.id, threadId);
      if (!script) return { shell, check: null };
      const check: ProjectCheck = {
        name: script.name,
        command: script.command,
        cwd: projectScriptCwd({
          project: { cwd: project.workspaceRoot },
          worktreePath: shell.worktreePath,
        }),
        env: projectScriptRuntimeEnv({
          project: { cwd: project.workspaceRoot },
          worktreePath: shell.worktreePath,
        }),
      };
      return { shell, check };
    });

    const getOrCreateGate = (threadId: ThreadId, check: ProjectCheck) => {
      const signature = checkSignature(check);
      const existing = gatesByThread.get(threadId);
      if (existing && existing.signature === signature) return existing.gate;
      const gate = makeProjectCheckGate(check, runCheck);
      gatesByThread.set(threadId, { signature, gate });
      return gate;
    };

    const appendCheckWarning = Effect.fn("ProjectCheckReactor.appendCheckWarning")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly turnId: TurnId;
        readonly summary: string;
        readonly checkName: string;
        readonly tag: string;
      }) {
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(
            `project-check-warning:${input.tag}:${input.threadId}:${input.turnId}`,
          ),
          threadId: input.threadId,
          activity: {
            id: EventId.make(
              `project-check-warning:${input.tag}:${input.threadId}:${input.turnId}`,
            ),
            tone: "info",
            kind: "runtime.warning",
            summary: input.summary,
            payload: { message: input.summary, checkName: input.checkName },
            turnId: input.turnId,
            createdAt: now,
          },
          createdAt: now,
        });
      },
    );

    const executeCheckForTurn = Effect.fn("ProjectCheckReactor.executeCheckForTurn")(function* (
      threadId: ThreadId,
      turnId: TurnId,
      controller: AbortController,
    ) {
      const { shell, check } = yield* resolveCheckForThread(threadId);
      if (!check) {
        gatesByThread.delete(threadId);
        return;
      }
      if (controller.signal.aborted) return;

      const gate = getOrCreateGate(threadId, check);
      gate.noteEdit();
      const outcome = yield* Effect.tryPromise(() => gate.beforeStop(controller.signal));
      if (controller.signal.aborted) return;

      // Re-verify thread state after the command settles so a newer user turn
      // or stop during the check always wins.
      const latestShell = Option.isSome(snapshotQuery)
        ? Option.getOrUndefined(yield* snapshotQuery.value.getThreadShellById(threadId))
        : shell;
      if (Option.isSome(snapshotQuery)) {
        if (
          !latestShell ||
          latestShell.archivedAt !== null ||
          latestShell.isSideChat ||
          isAwaitingPersonDecision(latestShell) ||
          (latestShell.latestTurn?.turnId !== undefined && latestShell.latestTurn.turnId !== turnId)
        ) {
          return;
        }
      }

      if (outcome.block) {
        // Keep the thread armed across the check-fix follow-up turn so shell-only
        // fixes (without another file_change item) still re-run the check.
        editedThreads.add(threadId);
        pendingCheckFollowUpThreads.add(threadId);
        yield* appendCheckWarning({
          threadId,
          turnId,
          summary: PROJECT_CHECK_FAILED_WORKLOG_SUMMARY,
          checkName: check.name,
          tag: "failed",
        });
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`project-check-turn:${threadId}:${turnId}`),
          threadId,
          message: {
            messageId: projectCheckMessageId(threadId, turnId),
            role: "user",
            text: outcome.reason,
            inputOrigin: "agent-loop",
            attachments: [],
          },
          ...(latestShell ? { modelSelection: latestShell.modelSelection } : {}),
          runtimeMode: latestShell?.runtimeMode ?? "full-access",
          interactionMode: latestShell?.interactionMode ?? "default",
          createdAt: now,
        });
        return;
      }

      pendingCheckFollowUpThreads.delete(threadId);
      gatesByThread.delete(threadId);
      if (outcome.notice) {
        yield* appendCheckWarning({
          threadId,
          turnId,
          summary: outcome.notice,
          checkName: check.name,
          tag: "exhausted",
        });
      }
    });

    // A pooled turn runs on a Shared Backend session: no native Stop hook runs
    // the check there, and the pool reports no file-change items, so every
    // completed pooled turn is checked here.
    const handleRuntimeEvent = (event: ProviderRuntimeEvent): Effect.Effect<void> => {
      const nativeHooks = getProviderOrchestrationCapabilities(
        event.provider,
      ).runsNativeProjectCheckHooks;
      const needsRouteCheck =
        nativeHooks ||
        (event.type === "turn.completed" &&
          event.payload.state === "completed" &&
          !editedThreads.has(event.threadId));
      if (!needsRouteCheck) return handlePooledOrDedicatedEvent(event, false);
      return isSharedBackendThread(event.threadId).pipe(
        Effect.flatMap((pooled) =>
          nativeHooks && !pooled ? Effect.void : handlePooledOrDedicatedEvent(event, pooled),
        ),
      );
    };

    const handlePooledOrDedicatedEvent = (
      event: ProviderRuntimeEvent,
      pooled: boolean,
    ): Effect.Effect<void> => {
      if (pooled && event.type === "turn.completed" && event.payload.state === "completed") {
        editedThreads.add(event.threadId);
      }

      if (
        (event.type === "item.started" ||
          event.type === "item.updated" ||
          event.type === "item.completed") &&
        event.payload.itemType === "file_change" &&
        event.payload.status !== "failed"
      ) {
        editedThreads.add(event.threadId);
        return Effect.void;
      }

      if (event.type === "turn.started") {
        cancelActiveRun(event.threadId);
        // Reset any stale failure counter when a fresh non-check turn starts.
        if (!pendingCheckFollowUpThreads.delete(event.threadId)) {
          gatesByThread.delete(event.threadId);
        }
        return Effect.void;
      }

      if (event.type === "session.exited") {
        resetThreadState(event.threadId);
        return Effect.void;
      }

      if (event.type !== "turn.completed") return Effect.void;

      if (event.payload.state !== "completed") {
        resetThreadState(event.threadId);
        return Effect.void;
      }

      if (!editedThreads.has(event.threadId)) return Effect.void;
      editedThreads.delete(event.threadId);
      const turnId = event.turnId;
      if (!turnId) return Effect.void;

      cancelActiveRun(event.threadId);
      const controller = new AbortController();

      return Effect.gen(function* () {
        const fiber = yield* executeCheckForTurn(event.threadId, turnId, controller).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.void;
            return Effect.logWarning("project-check.failed", {
              threadId: event.threadId,
              turnId,
              cause: Cause.pretty(cause),
            });
          }),
          Effect.ensuring(
            Effect.sync(() => {
              const current = activeRunsByThread.get(event.threadId);
              if (current?.controller === controller) {
                activeRunsByThread.delete(event.threadId);
              }
            }),
          ),
          Effect.forkDetach,
        );
        activeRunsByThread.set(event.threadId, { controller, fiber });
        inFlightFibers.add(fiber);
        fiber.addObserver(() => {
          inFlightFibers.delete(fiber);
        });
      });
    };

    const worker = yield* makeDrainableWorker(handleRuntimeEvent);

    const start: ProjectCheckReactorShape["start"] = Effect.fn("start")(function* () {
      yield* Effect.forkScoped(
        Stream.runForEach(providerService.streamEvents, (event) => worker.enqueue(event)),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const run of activeRunsByThread.values()) {
            run.controller.abort();
          }
          activeRunsByThread.clear();
        }),
      );
    });

    const drain: ProjectCheckReactorShape["drain"] = Effect.gen(function* () {
      yield* worker.drain;
      while (inFlightFibers.size > 0) {
        const snapshot = [...inFlightFibers];
        yield* Effect.forEach(snapshot, (fiber) => Fiber.await(fiber), { discard: true });
      }
    });

    return { start, drain } satisfies ProjectCheckReactorShape;
  });

export const ProjectCheckReactorLive = Layer.effect(ProjectCheckReactor, makeProjectCheckReactor());
