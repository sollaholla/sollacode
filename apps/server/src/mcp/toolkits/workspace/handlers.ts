import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import { parseRemoteThreadId } from "@t3tools/shared/relayedEnvironments";
import {
  CommandId,
  EventId,
  MessageId,
  THREAD_MODEL_SWITCHED_ACTIVITY_KIND,
  ThreadId,
  type ModelSelection,
  type OrchestrationThreadShell,
  type ServerProvider,
  type TerminalSummary,
} from "@t3tools/contracts";
import { ORCHESTRATOR_CALLER_ID } from "@t3tools/shared/orchestratorCaller";
import { encodeTerminalWrite, visibleTerminalText } from "@t3tools/shared/terminalText";
import { threadRenameIdentityFields } from "@t3tools/shared/threadTitleAliases";
import { isThreadWorking, liveBackgroundTasks } from "@t3tools/shared/threadWorking";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import type { OrchestrationDispatchError } from "../../../orchestration/Errors.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import {
  availableAlternativeProviders,
  detectThreadUsageLimit,
  formatMessageUsageLimitRefusal,
  readProviderSnapshots,
  usageLimitErrorCode,
} from "../../../provider/usageLimitStatus.ts";
import {
  modelPolicyError,
  resolveThreadModelPolicies,
} from "../../../orchestration/modelAccessPolicy.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import { TerminalManager } from "../../../terminal/Manager.ts";
import { heldMessageDetail, sendOrHold } from "../../../vibe/sendOrHold.ts";
import { VibeBoards } from "../../../vibe/VibeBoards.ts";
import { AgentCalls, type AgentCallRingOutcome } from "../../../vm/AgentCalls.ts";
import { WorkspaceOrchestrationToolkit } from "./tools.ts";
import {
  PROVIDER_USAGE_STALE_AFTER_MS,
  resolveModelSwitch,
  selectionEffort,
  summarizeProviderUsage,
} from "./providerUsage.ts";
import { settleCallerRefusal, settleStateRefusal, settleTargetRefusal } from "./settle.ts";
import {
  ORCHESTRATOR_ONLY_WORKSPACE_ACTIONS,
  WorkspaceOrchestrationInvalidInputError,
  WorkspaceOrchestrationOperationFailedError,
  WorkspaceOrchestrationRefusedError,
  WorkspaceOrchestrationScopeError,
  WorkspaceOrchestrationTerminalNotFoundError,
  WorkspaceOrchestrationThreadNotFoundError,
  type WorkspaceOrchestrationInput,
  type WorkspaceSettleOutcome,
  type WorkspaceTerminalDetail,
  type WorkspaceTerminalSummary,
  type WorkspaceThreadSummary,
} from "./types.ts";

/**
 * Collapses a shell row into the small shape the orchestrator reasons about.
 * Everything here is derivable client-side too, but the model is talking to the
 * server, and sending it the raw shell would waste most of its context on
 * fields it never uses (worktree paths, model options, snooze bookkeeping).
 */
/** `sideChatOf` when this is a side chat whose parent is still present. */
function sideChatParentTitle(
  shell: OrchestrationThreadShell,
  threadsById: ReadonlyMap<string, OrchestrationThreadShell> | undefined,
): { readonly sideChatOf?: string } {
  if (shell.isSideChat !== true) return {};
  const parentId = shell.sideChatParentThreadId;
  if (parentId === undefined || parentId === null || threadsById === undefined) return {};
  const parent = threadsById.get(parentId);
  return parent === undefined ? {} : { sideChatOf: parent.title };
}

function compactTerminals(
  terminals: ReadonlyArray<TerminalSummary>,
): ReadonlyArray<WorkspaceTerminalSummary> {
  return terminals.map((terminal) => ({
    terminalId: terminal.terminalId,
    label: terminal.label,
    status: terminal.status,
    hasRunningSubprocess: terminal.hasRunningSubprocess,
  }));
}

function compactModel(selection: ModelSelection): WorkspaceThreadSummary["model"] {
  const effort = selectionEffort(selection);
  return {
    instanceId: selection.instanceId,
    model: selection.model,
    ...(effort === undefined ? {} : { effort }),
  };
}

export function summarizeThread(
  shell: OrchestrationThreadShell,
  context: {
    /** All live threads, so a side chat can name the conversation it hangs off. */
    readonly threadsById?: ReadonlyMap<string, OrchestrationThreadShell>;
    /** Project titles by id, so a thread can be found by the project a person names. */
    readonly projectTitles?: ReadonlyMap<string, string>;
    readonly terminals?: ReadonlyArray<TerminalSummary>;
    /** Provider snapshots used to surface usage-limit pause/exhaustion metadata. */
    readonly providers?: ReadonlyArray<ServerProvider>;
    /** Background tasks that stopped reporting go stale against this clock. */
    readonly nowMs: number;
  },
): WorkspaceThreadSummary {
  const latestTurnState = shell.latestTurn?.state;
  // The sidebar's Working rule. Reading only the turn called a thread idle
  // while its background tasks ran on after the turn, or while its next turn
  // was scheduled (2026-10-12).
  const isWorking = isThreadWorking(shell, context.nowMs);
  const backgroundTasks = liveBackgroundTasks(shell, context.nowMs);
  const projectTitle = context.projectTitles?.get(shell.projectId);

  // Approvals and input requests are raised by a turn that is still in flight,
  // so they are real while the thread works. A proposed plan is not: the
  // thread waits on it only once settled. `hasActionableProposedPlan` is the
  // newest plan that is neither implemented nor closed (a Build or Agent
  // message from the person implements it), in any mode - an agent can propose a
  // plan on its own outside Plan mode. Same gate as the sidebar's "Plan Ready"
  // row; mirrors resolveWaitingOn on the client.
  const latestTurn = shell.latestTurn;
  const stoppedForProposedPlan =
    !isWorking &&
    shell.hasActionableProposedPlan &&
    Boolean(latestTurn?.startedAt) &&
    Boolean(latestTurn?.completedAt) &&
    shell.session?.status !== "running";
  const waitingOn = shell.hasPendingApprovals
    ? ("approval" as const)
    : shell.hasPendingUserInput
      ? ("user-input" as const)
      : stoppedForProposedPlan
        ? ("proposed-plan" as const)
        : ("nothing" as const);

  const usageLimit = detectThreadUsageLimit(shell, context.providers ?? [], context.nowMs);
  return {
    threadId: shell.id,
    projectId: shell.projectId,
    ...(projectTitle === undefined ? {} : { projectTitle }),
    title: shell.title,
    ...threadRenameIdentityFields(shell.previousTitles),
    status: shell.session?.status ?? "idle",
    waitingOn,
    isWorking,
    ...(backgroundTasks === null ? {} : { backgroundTaskCount: backgroundTasks.count }),
    ...(shell.pendingWork == null
      ? {}
      : {
          pendingWork: {
            kind: shell.pendingWork.kind,
            state: shell.pendingWork.state,
            ...(shell.pendingWork.waitingFor === undefined
              ? {}
              : { waitingFor: shell.pendingWork.waitingFor }),
          },
        }),
    isSideChat: shell.isSideChat === true,
    ...sideChatParentTitle(shell, context.threadsById),
    // `settledOverride` wins over the derived timestamp, matching the client's
    // effectiveSettled(): a user who explicitly reactivated a thread has not
    // settled it, however old settledAt is.
    settled:
      shell.isSideChat !== true &&
      (shell.settledOverride === "settled" ||
        (shell.settledOverride !== "active" && shell.settledAt !== null)),
    ...(shell.updatedAt === undefined ? {} : { lastActivityAt: shell.updatedAt }),
    ...(latestTurnState === undefined ? {} : { latestTurnState }),
    model: compactModel(shell.modelSelection),
    ...(usageLimit?.source === "session-paused" ? { pausedOnUsageLimit: true } : {}),
    ...(usageLimit ? { usageLimit } : {}),
    terminals: compactTerminals(context.terminals ?? []),
  };
}

/** How long a side chat that closed itself may run on before the close is dropped. */
const SELF_CLOSE_WAIT = "30 minutes";

export const handleWorkspaceOrchestration = Effect.fn("WorkspaceOrchestration.handle")(function* (
  input: WorkspaceOrchestrationInput,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;

  // Reading the workspace is open to every chat. The actions that change
  // another thread are gated on identity, not on a capability flag, so widening
  // a capability set somewhere else can never grant them to an ordinary thread;
  // other chats message a thread through workspace_consult instead.
  const isOrchestrator = isOrchestratorThreadId(invocation.threadId);
  const allowed = ORCHESTRATOR_ONLY_WORKSPACE_ACTIONS.has(input.action)
    ? isOrchestrator
    : isOrchestrator || invocation.capabilities.has("collaboration");
  if (!allowed) {
    return yield* new WorkspaceOrchestrationScopeError({
      threadId: invocation.threadId,
      action: input.action,
    });
  }

  const projection = yield* ProjectionSnapshotQuery;
  const engine = yield* OrchestrationEngineService;
  const crypto = yield* Crypto.Crypto;
  const terminalManager = yield* TerminalManager;

  const readSnapshot = Effect.fn("WorkspaceOrchestration.readSnapshot")(function* () {
    return yield* projection
      .getShellSnapshot()
      .pipe(
        Effect.mapError(
          () => new WorkspaceOrchestrationOperationFailedError({ operation: "reading threads" }),
        ),
      );
  });
  const readThreads = Effect.fn("WorkspaceOrchestration.readThreads")(function* () {
    return (yield* readSnapshot()).threads;
  });

  const requireThread = Effect.fn("WorkspaceOrchestration.requireThread")(function* (
    threadId: ThreadId,
  ) {
    const threads = yield* readThreads();
    const found = threads.find((thread) => thread.id === threadId);
    if (!found) {
      return yield* new WorkspaceOrchestrationThreadNotFoundError({ threadId });
    }
    return found;
  });

  // The input schema is a flat struct (MCP requires a top-level object
  // schema), so per-action required fields are enforced here.
  const requireThreadId = Effect.fn("WorkspaceOrchestration.requireThreadId")(function* () {
    if (input.threadId === undefined) {
      return yield* new WorkspaceOrchestrationInvalidInputError({
        action: input.action,
        missing: "threadId",
      });
    }
    return input.threadId;
  });

  const requireTerminalId = Effect.fn("WorkspaceOrchestration.requireTerminalId")(function* () {
    const terminalId = input.terminalId?.trim() ?? "";
    if (terminalId.length === 0) {
      return yield* new WorkspaceOrchestrationInvalidInputError({
        action: input.action,
        missing: "terminalId",
      });
    }
    return terminalId;
  });

  const listKnownTerminals = Effect.fn("WorkspaceOrchestration.listKnownTerminals")(function* (
    threadId?: ThreadId,
  ) {
    // An inventory failure must not take down list_threads. An empty list is
    // the honest answer when the terminal manager cannot be reached.
    return yield* terminalManager
      .list(threadId === undefined ? {} : { threadId })
      .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<TerminalSummary>)));
  });

  const describeTerminal = (
    terminal: TerminalSummary,
    threadsById: ReadonlyMap<string, OrchestrationThreadShell>,
  ): WorkspaceTerminalDetail => ({
    threadId: ThreadId.make(terminal.threadId),
    threadTitle: threadsById.get(terminal.threadId)?.title ?? terminal.threadId,
    terminalId: terminal.terminalId,
    label: terminal.label,
    status: terminal.status,
    hasRunningSubprocess: terminal.hasRunningSubprocess,
    cwd: terminal.cwd,
  });

  switch (input.action) {
    case "list_threads": {
      const { threads, projects } = yield* readSnapshot();
      const providers = yield* readProviderSnapshots();
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const projectTitles = new Map(
        projects.map((project) => [project.id, project.title] as const),
      );
      const terminals = yield* listKnownTerminals();
      const terminalsByThread = new Map<string, TerminalSummary[]>();
      for (const terminal of terminals) {
        const existing = terminalsByThread.get(terminal.threadId) ?? [];
        existing.push(terminal);
        terminalsByThread.set(terminal.threadId, existing);
      }
      const threadsById = new Map(threads.map((thread) => [thread.id, thread] as const));
      const summaries = threads
        .filter((thread) => thread.archivedAt === null)
        // Neither the caller nor the orchestrator is listed: a chat never needs
        // to act on itself, and listing it invites the model to send itself
        // messages and loop.
        .filter((thread) => thread.id !== invocation.threadId && !isOrchestratorThreadId(thread.id))
        .map((thread) =>
          summarizeThread(thread, {
            threadsById,
            projectTitles,
            terminals: terminalsByThread.get(thread.id) ?? [],
            providers,
            nowMs,
          }),
        )
        .filter((thread) => (input.includeSideChats === true ? true : !thread.isSideChat))
        .filter((thread) => (input.includeSettled === true ? true : !thread.settled));

      return {
        action: "list_threads" as const,
        threads: summaries,
        totalCount: summaries.length,
      };
    }

    case "describe_thread": {
      const threadId = yield* requireThreadId();
      // The whole snapshot rather than just this thread: describing a side chat
      // without naming its parent is the case this is most often called for,
      // and `requireThread` already reads every thread to find one.
      const { threads, projects } = yield* readSnapshot();
      const thread = threads.find((candidate) => candidate.id === threadId);
      if (!thread) {
        return yield* new WorkspaceOrchestrationThreadNotFoundError({ threadId });
      }
      const providers = yield* readProviderSnapshots();
      const threadsById = new Map(threads.map((candidate) => [candidate.id, candidate] as const));
      const projectTitles = new Map(
        projects.map((project) => [project.id, project.title] as const),
      );
      const terminals = yield* listKnownTerminals(threadId);
      return {
        action: "describe_thread" as const,
        thread: summarizeThread(thread, {
          threadsById,
          projectTitles,
          terminals,
          providers,
          nowMs: DateTime.toEpochMillis(yield* DateTime.now),
        }),
      };
    }

    case "list_terminals": {
      const threads = yield* readThreads();
      const threadsById = new Map(threads.map((thread) => [thread.id, thread] as const));
      const terminals = yield* listKnownTerminals(input.threadId);
      const details = terminals
        .filter((terminal) => !isOrchestratorThreadId(terminal.threadId))
        .map((terminal) => describeTerminal(terminal, threadsById));
      return {
        action: "list_terminals" as const,
        terminals: details,
        totalCount: details.length,
      };
    }

    case "read_terminal": {
      const threadId = yield* requireThreadId();
      const terminalId = yield* requireTerminalId();
      const thread = yield* requireThread(threadId);
      const snapshot = yield* terminalManager.read({ threadId, terminalId }).pipe(
        Effect.mapError((error) =>
          error._tag === "TerminalSessionLookupError"
            ? new WorkspaceOrchestrationTerminalNotFoundError({ threadId, terminalId })
            : new WorkspaceOrchestrationOperationFailedError({
                operation: "reading a terminal",
                threadId,
              }),
        ),
      );
      const listed = yield* listKnownTerminals(threadId);
      const live = listed.find((terminal) => terminal.terminalId === terminalId);
      const presented = visibleTerminalText(snapshot.history);
      return {
        action: "read_terminal" as const,
        terminal: {
          threadId,
          threadTitle: thread.title,
          terminalId: snapshot.terminalId,
          label: snapshot.label,
          status: snapshot.status,
          hasRunningSubprocess: live?.hasRunningSubprocess ?? false,
          cwd: snapshot.cwd,
        },
        output: presented.text,
        truncated: presented.truncated,
      };
    }

    case "write_to_terminal": {
      const threadId = yield* requireThreadId();
      const terminalId = yield* requireTerminalId();
      yield* requireThread(threadId);
      const data = input.data ?? "";
      const submit = input.submit !== false;
      const payload = encodeTerminalWrite(data, submit);
      if (payload.length === 0) {
        return yield* new WorkspaceOrchestrationInvalidInputError({
          action: input.action,
          missing: "data",
        });
      }
      const snapshot = yield* terminalManager.read({ threadId, terminalId }).pipe(
        Effect.mapError((error) =>
          error._tag === "TerminalSessionLookupError"
            ? new WorkspaceOrchestrationTerminalNotFoundError({ threadId, terminalId })
            : new WorkspaceOrchestrationOperationFailedError({
                operation: "reading a terminal",
                threadId,
              }),
        ),
      );
      if (snapshot.status !== "running") {
        return yield* new WorkspaceOrchestrationOperationFailedError({
          operation: "writing to a terminal that is not running",
          threadId,
        });
      }
      yield* terminalManager.write({ threadId, terminalId, data: payload }).pipe(
        Effect.mapError(
          () =>
            new WorkspaceOrchestrationOperationFailedError({
              operation: "writing to a terminal",
              threadId,
            }),
        ),
      );
      return {
        action: "write_to_terminal" as const,
        threadId,
        terminalId,
        written: true,
        submitted: submit,
      };
    }

    case "send_to_thread": {
      const threadId = yield* requireThreadId();
      const message = input.message;
      if (message === undefined) {
        return yield* new WorkspaceOrchestrationInvalidInputError({
          action: input.action,
          missing: "message",
        });
      }
      if (isOrchestratorThreadId(threadId)) {
        // Writing into itself would start a turn that can call this tool again.
        return yield* new WorkspaceOrchestrationThreadNotFoundError({ threadId });
      }
      const thread = yield* requireThread(threadId);
      const nowDateTime = yield* DateTime.now;
      const now = DateTime.formatIso(nowDateTime);
      const nowMs = DateTime.toEpochMillis(nowDateTime);
      const randomId = crypto.randomUUIDv4.pipe(
        Effect.mapError(
          () =>
            new WorkspaceOrchestrationOperationFailedError({
              operation: "generating command identifiers",
            }),
        ),
      );
      // The orchestrator speaks for the person, but not while it is carrying out
      // a request from another computer: its messages keep that sender, so the
      // approval rules treat the work the same as if it had come directly.
      const trigger =
        projection.getTurnTrigger === undefined
          ? Option.none()
          : yield* projection.getTurnTrigger(invocation.threadId).pipe(
              Effect.mapError(
                () =>
                  new WorkspaceOrchestrationOperationFailedError({
                    operation: "checking who started this request",
                    threadId: thread.id,
                  }),
              ),
            );
      const relayedFrom = Option.match(trigger, {
        onNone: () => undefined,
        onSome: ({ senderThreadId, senderThreadIds }) =>
          (senderThreadIds ?? (senderThreadId === null ? [] : [senderThreadId])).find(
            (id) => parseRemoteThreadId(id) !== null,
          ),
      });

      const messageId = MessageId.make(yield* randomId);
      const senderThreadId = relayedFrom ?? invocation.threadId;
      const senderThreadTitle = "Orchestrator";
      const send = Effect.gen(function* () {
        const providers = yield* readProviderSnapshots();
        const usageLimit = detectThreadUsageLimit(thread, providers, nowMs);
        if (usageLimit !== null) {
          const alternatives = availableAlternativeProviders(
            providers,
            usageLimit.providerInstanceId,
            nowMs,
          );
          return yield* new WorkspaceOrchestrationRefusedError({
            reason: formatMessageUsageLimitRefusal({
              targetLabel: `"${thread.title}"`,
              usageLimit,
              alternatives,
              canSwitchTargetModel: true,
            }),
            code: usageLimitErrorCode(usageLimit),
            usageLimit,
          });
        }
        yield* engine
          .dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(yield* randomId),
            threadId: thread.id,
            message: {
              messageId,
              role: "user",
              senderThreadId,
              senderThreadTitle,
              text: message,
              attachments: [],
            },
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            createdAt: now,
          })
          .pipe(
            Effect.mapError(
              () =>
                new WorkspaceOrchestrationOperationFailedError({
                  operation: "sending a message",
                  threadId: thread.id,
                }),
            ),
          );
      });
      const outcome = yield* sendOrHold({
        boards: yield* Effect.serviceOption(VibeBoards),
        message: {
          threadId: thread.id,
          messageId,
          senderThreadId,
          senderTitle: senderThreadTitle,
          writtenBy: invocation.threadId,
          forPerson: relayedFrom === undefined,
          text: message,
        },
        send,
        onBoardError: (error) => new WorkspaceOrchestrationRefusedError({ reason: error.message }),
      });

      return {
        action: "send_to_thread" as const,
        threadId: thread.id,
        delivered: !outcome.held,
        ...(outcome.held ? { detail: heldMessageDetail(outcome.itemTitle) } : {}),
      };
    }

    case "interrupt_thread": {
      const threadId = yield* requireThreadId();
      if (threadId === invocation.threadId) {
        // Interrupting itself would stop the very turn making this call.
        return yield* new WorkspaceOrchestrationThreadNotFoundError({ threadId });
      }
      const thread = yield* requireThread(threadId);
      const randomId = crypto.randomUUIDv4.pipe(
        Effect.mapError(
          () =>
            new WorkspaceOrchestrationOperationFailedError({
              operation: "generating command identifiers",
            }),
        ),
      );
      const interruptedAt = DateTime.formatIso(yield* DateTime.now);

      yield* engine
        .dispatch({
          type: "thread.turn.interrupt",
          commandId: CommandId.make(yield* randomId),
          threadId: thread.id,
          createdAt: interruptedAt,
        })
        .pipe(
          Effect.mapError(
            () =>
              new WorkspaceOrchestrationOperationFailedError({
                operation: "interrupting a turn",
                threadId: thread.id,
              }),
          ),
        );

      return { action: "interrupt_thread" as const, threadId: thread.id, interrupted: true };
    }

    case "close_side_chat": {
      const threadId = yield* requireThreadId();
      const thread = yield* requireThread(threadId);
      if (thread.isSideChat !== true) {
        return yield* new WorkspaceOrchestrationRefusedError({
          reason: `"${thread.title}" is not a side chat, so it can't be closed this way.`,
        });
      }
      const closeNow = Effect.gen(function* () {
        const randomId = crypto.randomUUIDv4.pipe(
          Effect.mapError(
            () =>
              new WorkspaceOrchestrationOperationFailedError({
                operation: "generating command identifiers",
              }),
          ),
        );
        const closing = (yield* projection.getThreadShellById(threadId).pipe(
          Effect.mapError(
            () =>
              new WorkspaceOrchestrationOperationFailedError({
                operation: "reading the side chat",
                threadId,
              }),
          ),
        )).pipe(Option.getOrNull);
        // Closed some other way while waiting for its turn to end.
        if (closing === null || closing.archivedAt !== null) return;
        const failedTo = (operation: string) => () =>
          new WorkspaceOrchestrationOperationFailedError({ operation, threadId });
        yield* engine
          .dispatch({
            type: "thread.archive",
            commandId: CommandId.make(yield* randomId),
            threadId,
          })
          .pipe(Effect.mapError(failedTo("archiving the side chat")));
        // The same cleanup a person's close gets: nothing keeps running behind it.
        if (closing.session !== null && closing.session.status !== "stopped") {
          yield* engine
            .dispatch({
              type: "thread.session.stop",
              commandId: CommandId.make(yield* randomId),
              threadId,
              createdAt: DateTime.formatIso(yield* DateTime.now),
            })
            .pipe(
              Effect.catch((cause) =>
                Effect.logWarning("could not stop a closed side chat's session", {
                  threadId,
                  cause,
                }),
              ),
            );
        }
        yield* terminalManager.close({ threadId }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("could not close a closed side chat's terminals", {
              threadId,
              cause,
            }),
          ),
        );
      });

      if (threadId === invocation.threadId) {
        // Archiving now would stop the very turn making this call, cutting off
        // its reply, so a side chat leaves when its turn ends.
        yield* engine.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "thread.session-set" &&
              event.aggregateId === threadId &&
              event.payload.session.activeTurnId === null,
          ),
          Stream.runHead,
          Effect.timeoutOption(SELF_CLOSE_WAIT),
          Effect.flatMap((ended) => (Option.isSome(ended) ? closeNow : Effect.void)),
          Effect.catchCause((cause) =>
            Effect.logWarning("a side chat could not close itself", { threadId, cause }),
          ),
          Effect.forkDetach,
        );
        return {
          action: "close_side_chat" as const,
          threadId,
          closed: "after_this_turn" as const,
        };
      }

      if (isThreadWorking(thread, DateTime.toEpochMillis(yield* DateTime.now))) {
        return yield* new WorkspaceOrchestrationRefusedError({
          reason: `"${thread.title}" is still working, so closing it would cut that off. Wait until it finishes, or ask it to close itself.`,
        });
      }
      yield* closeNow;
      return { action: "close_side_chat" as const, threadId, closed: "archived" as const };
    }

    case "settle_threads":
    case "unsettle_threads": {
      if (input.threadIds === undefined) {
        return yield* new WorkspaceOrchestrationInvalidInputError({
          action: input.action,
          missing: "threadIds",
        });
      }
      const settling = input.action === "settle_threads";
      const caller = yield* projection.getThreadShellById(invocation.threadId).pipe(
        Effect.mapError(
          () =>
            new WorkspaceOrchestrationOperationFailedError({
              operation: "checking the calling chat's access",
            }),
        ),
      );
      const callerRefusal = settleCallerRefusal(invocation.threadId, Option.getOrNull(caller));
      if (callerRefusal !== null) {
        return yield* new WorkspaceOrchestrationRefusedError({ reason: callerRefusal });
      }
      const providers = settling ? yield* readProviderSnapshots() : [];

      // Each thread is read just before it is changed, so one that woke since
      // the caller listed it, or earlier in this batch, is seen as it is now.
      const changeOne = Effect.fn("WorkspaceOrchestration.settleOne")(function* (
        threadId: ThreadId,
      ): Effect.fn.Return<
        WorkspaceSettleOutcome,
        OrchestrationDispatchError | PlatformError.PlatformError
      > {
        const thread = Option.getOrNull(yield* projection.getThreadShellById(threadId));
        if (thread === null || thread.archivedAt !== null) {
          return { threadId, outcome: "not_found" };
        }
        const { title } = thread;
        const targetRefusal = settleTargetRefusal(thread, invocation.threadId);
        if (targetRefusal !== null) {
          return { threadId, title, outcome: "refused", reason: targetRefusal };
        }
        if (settling) {
          if (thread.settledOverride === "settled") {
            return { threadId, title, outcome: "already_settled" };
          }
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const stateRefusal = settleStateRefusal(
            thread,
            summarizeThread(thread, { providers, nowMs }),
            { nowMs, minIdleMinutes: input.minIdleMinutes },
          );
          if (stateRefusal !== null) {
            return { threadId, title, outcome: "refused", reason: stateRefusal };
          }
        } else if (thread.settledOverride === "active") {
          return { threadId, title, outcome: "already_active" };
        }
        const commandId = CommandId.make(yield* crypto.randomUUIDv4);
        return yield* engine
          .dispatch(
            settling
              ? { type: "thread.settle", commandId, threadId }
              : { type: "thread.unsettle", commandId, threadId, reason: "user" },
          )
          .pipe(
            Effect.as<WorkspaceSettleOutcome>({
              threadId,
              title,
              outcome: settling ? "settled" : "unsettled",
            }),
            // The decider has the last word, e.g. on a message sent just now.
            Effect.catchTag("OrchestrationCommandInvariantError", (error) =>
              Effect.succeed<WorkspaceSettleOutcome>({
                threadId,
                title,
                outcome: "refused",
                reason: error.detail,
              }),
            ),
          );
      });

      const results = yield* Effect.forEach([...new Set(input.threadIds)], (threadId) =>
        changeOne(threadId).pipe(
          // Failing the call here would hide what the batch already changed.
          Effect.catch((cause) =>
            Effect.logWarning("could not change a chat's settled state", { threadId, cause }).pipe(
              Effect.as<WorkspaceSettleOutcome>({
                threadId,
                outcome: "refused",
                reason: "Something went wrong on the server. Try this one again.",
              }),
            ),
          ),
        ),
      );
      const countOf = (...outcomes: ReadonlyArray<WorkspaceSettleOutcome["outcome"]>) =>
        results.filter((result) => outcomes.includes(result.outcome)).length;
      return {
        action: input.action,
        results,
        changedCount: countOf("settled", "unsettled"),
        skippedCount: countOf("refused", "not_found"),
      };
    }

    case "provider_usage": {
      const providerRegistry = yield* ProviderRegistry;
      // Readings older than the bar's "Stale" line are re-checked first, the
      // way a connecting client asks; a slow probe falls back to what is cached.
      yield* providerRegistry
        .refreshStale(PROVIDER_USAGE_STALE_AFTER_MS)
        .pipe(Effect.timeoutOption("10 seconds"), Effect.ignoreCause({ log: true }));
      const providers = yield* providerRegistry.getProviders;
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const selected = providers.filter(
        (provider) =>
          provider.availability !== "unavailable" &&
          (input.instanceId === undefined
            ? provider.enabled
            : provider.instanceId === input.instanceId),
      );
      if (input.instanceId !== undefined && selected.length === 0) {
        return yield* new WorkspaceOrchestrationRefusedError({
          reason: `No provider instance '${input.instanceId}'. Call provider_usage without instanceId to list them.`,
        });
      }
      return {
        action: "provider_usage" as const,
        checkedAt: DateTime.formatIso(now),
        providers: selected.map((provider) =>
          summarizeProviderUsage(provider, {
            nowMs,
            listAllModels: input.instanceId !== undefined,
          }),
        ),
      };
    }

    case "set_thread_model": {
      const threadId = yield* requireThreadId();
      if (input.instanceId === undefined) {
        return yield* new WorkspaceOrchestrationInvalidInputError({
          action: input.action,
          missing: "instanceId",
        });
      }
      if (input.model === undefined) {
        return yield* new WorkspaceOrchestrationInvalidInputError({
          action: input.action,
          missing: "model",
        });
      }
      if (isOrchestratorThreadId(threadId)) {
        return yield* new WorkspaceOrchestrationRefusedError({
          reason: "The orchestrator's model is set in Settings, not by another chat.",
        });
      }
      const { threads } = yield* readSnapshot();
      const thread = threads.find((candidate) => candidate.id === threadId);
      if (!thread) {
        return yield* new WorkspaceOrchestrationThreadNotFoundError({ threadId });
      }
      if (thread.archivedAt !== null) {
        return yield* new WorkspaceOrchestrationRefusedError({
          reason: `"${thread.title}" is archived. Its model can be changed after the person restores it.`,
        });
      }
      const providerRegistry = yield* ProviderRegistry;
      const providers = yield* providerRegistry.getProviders;
      const provider = providers.find((candidate) => candidate.instanceId === input.instanceId);
      const resolved = resolveModelSwitch({
        provider,
        instanceId: input.instanceId,
        model: input.model,
        effort: input.effort,
        current: thread.modelSelection,
      });
      if ("refused" in resolved) {
        return yield* new WorkspaceOrchestrationRefusedError({ reason: resolved.refused });
      }
      // Model restrictions on the chat (or its agent) bind a switch the same
      // way they bind the person's picker; the turn would be refused anyway.
      const settings = yield* (yield* ServerSettingsService).getSettings.pipe(
        Effect.mapError(
          () =>
            new WorkspaceOrchestrationOperationFailedError({
              operation: "reading model restrictions",
              threadId: thread.id,
            }),
        ),
      );
      const policies = yield* resolveThreadModelPolicies({
        threadId: thread.id,
        settings,
        getThread: projection.getThreadShellById,
      }).pipe(
        Effect.mapError(
          () =>
            new WorkspaceOrchestrationOperationFailedError({
              operation: "reading model restrictions",
              threadId: thread.id,
            }),
        ),
      );
      const blocked = modelPolicyError(policies, resolved);
      if (blocked !== null) {
        return yield* new WorkspaceOrchestrationRefusedError({ reason: blocked });
      }
      // Some bridged providers cannot change model inside a running session;
      // the person's own picker leaves those to a new chat, and so does this.
      if (
        provider?.requiresNewThreadForModelChange === true &&
        thread.modelSelection.instanceId === resolved.instanceId &&
        thread.modelSelection.model !== resolved.model &&
        thread.session !== null &&
        thread.session.status !== "stopped"
      ) {
        return yield* new WorkspaceOrchestrationRefusedError({
          reason: `${provider.displayName ?? provider.instanceId} cannot change model inside a running session. Move the chat to another provider instance, or start a new chat.`,
        });
      }

      const nowDateTime = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(nowDateTime);
      const previousOptions = thread.modelSelection.options ?? [];
      const nextOptions = resolved.options ?? [];
      const changed =
        thread.modelSelection.instanceId !== resolved.instanceId ||
        thread.modelSelection.model !== resolved.model ||
        previousOptions.length !== nextOptions.length ||
        nextOptions.some(
          (option) =>
            previousOptions.find((previous) => previous.id === option.id)?.value !== option.value,
        );
      const base = {
        action: "set_thread_model" as const,
        threadId: thread.id,
        title: thread.title,
        previousModelSelection: thread.modelSelection,
        modelSelection: changed ? resolved : thread.modelSelection,
        changed,
        effectiveOn: "next_turn" as const,
        targetIsWorking: isThreadWorking(thread, nowMs),
      };
      if (!changed) return { ...base, noticePosted: false };

      const randomId = crypto.randomUUIDv4.pipe(
        Effect.mapError(
          () =>
            new WorkspaceOrchestrationOperationFailedError({
              operation: "generating command identifiers",
            }),
        ),
      );
      // The same command thread_collaboration set_model uses on its own chat:
      // it takes effect on the next turn and never interrupts the current one.
      // Access and interaction mode are left alone.
      yield* engine
        .dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make(yield* randomId),
          threadId: thread.id,
          modelSelection: resolved,
        })
        .pipe(
          Effect.mapError(
            () =>
              new WorkspaceOrchestrationOperationFailedError({
                operation: "switching the chat's model",
                threadId: thread.id,
              }),
          ),
        );

      // A line in that chat saying who moved it and why, so a model change
      // the person did not make is never a mystery.
      const callerTitle = isOrchestratorThreadId(invocation.threadId)
        ? "Orchestrator"
        : invocation.threadId === thread.id
          ? "this chat"
          : `"${threads.find((candidate) => candidate.id === invocation.threadId)?.title ?? "another chat"}"`;
      const describe = (selection: ModelSelection) => {
        const owner = providers.find((candidate) => candidate.instanceId === selection.instanceId);
        const name =
          owner?.models.find((candidate) => candidate.slug === selection.model)?.name ??
          selection.model;
        const effort = selectionEffort(selection);
        const instance = owner?.displayName?.trim() || selection.instanceId;
        return `${name} on ${instance}${effort === undefined ? "" : ` (${effort})`}`;
      };
      const createdAt = DateTime.formatIso(nowDateTime);
      const reason = input.reason?.trim();
      const noticePosted = yield* Effect.gen(function* () {
        const activityId = yield* randomId;
        yield* engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(`server:thread-model-switched:${activityId}`),
          threadId: thread.id,
          activity: {
            id: EventId.make(`thread-model-switched:${activityId}`),
            tone: "info",
            kind: THREAD_MODEL_SWITCHED_ACTIVITY_KIND,
            summary: `Model switched to ${describe(resolved)} by ${callerTitle}${reason ? `: ${reason}` : ""}`,
            payload: {
              previousModelSelection: thread.modelSelection,
              modelSelection: resolved,
              byThreadId: invocation.threadId,
              ...(reason ? { reason } : {}),
            },
            turnId: null,
            createdAt,
          },
          createdAt,
        });
        return true;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("could not post a model-switch notice", {
            threadId: thread.id,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
      return { ...base, noticePosted };
    }

    case "call_user": {
      const callReason = input.callReason?.trim();
      if (callReason === undefined || callReason.length === 0) {
        return yield* new WorkspaceOrchestrationInvalidInputError({
          action: input.action,
          missing: "callReason",
        });
      }
      const calls = yield* AgentCalls;
      const outcome = yield* calls.ring({
        vmAgentId: ORCHESTRATOR_CALLER_ID,
        reason: "request",
        topic: callReason,
        key: `orchestrator-request:${yield* crypto.randomUUIDv4.pipe(Effect.orDie)}`,
      });
      return { action: "call_user" as const, status: ORCHESTRATOR_CALL_STATUS[outcome.status] };
    }
  }
});

/** What call_user tells the orchestrator, so it knows its next step. */
const ORCHESTRATOR_CALL_STATUS: Record<AgentCallRingOutcome["status"], string> = {
  ringing:
    "ringing — if the person answers, the call's conversation arrives in this chat as messages. End your turn so you can reply to them.",
  disabled:
    "calls are turned off (Settings → Orchestrator → Agents can call me) or no voice key is set; write in this chat instead",
  "in-chat": "the person is already in this chat",
  "already-ringing": "already ringing",
  busy: "already on a call with the person",
  duplicate: "already ringing",
  cooldown: "rate-limited — write in this chat instead",
  "rate-limited": "rate-limited — write in this chat instead",
};

const handlers = {
  workspace_orchestration: handleWorkspaceOrchestration,
} satisfies Parameters<typeof WorkspaceOrchestrationToolkit.toLayer>[0];

export const WorkspaceOrchestrationToolkitHandlersLive =
  WorkspaceOrchestrationToolkit.toLayer(handlers);

export const __testing = {
  summarizeThread,
};
