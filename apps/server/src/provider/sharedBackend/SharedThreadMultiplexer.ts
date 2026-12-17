/**
 * SharedThreadMultiplexer — Effect-synchronized FIFO admission queue, dynamic
 * concurrency controller, per-thread cancellation, rotation queue draining,
 * crash re-dispatch, and routing violation enforcement for one Shared Backend
 * pool.
 *
 * Pure state transitions protected by `SynchronizedRef`, with deterministic
 * `Deferred` completion handles and zero sleeps or polling loops.
 *
 * @module provider/sharedBackend/SharedThreadMultiplexer
 */
import {
  MAX_SHARED_BACKEND_CONCURRENCY,
  MIN_SHARED_BACKEND_CONCURRENCY,
  type ProviderInstanceId,
  type SharedBackendPoolId,
  type SharedBackendThreadQueueState,
  type ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as SynchronizedRef from "effect/SynchronizedRef";

import type {
  ActiveMuxThreadView,
  SharedMuxConcurrencyView,
  SharedMuxRoutingViolationCounts,
  SharedMuxRoutingViolationKind,
  SharedMuxTurnOutcome,
  SharedMuxTurnSubmission,
} from "./types.ts";

interface MuxThreadEntry {
  readonly submission: SharedMuxTurnSubmission;
  readonly status: "queued" | "active" | "completed" | "cancelled" | "failed";
  readonly announcedToBackend: boolean;
  readonly updates: ReadonlyArray<{
    readonly progress: string;
    readonly status: "working" | "waiting";
    readonly at: string;
  }>;
  readonly completionDeferred: Deferred.Deferred<SharedMuxTurnOutcome>;
}

interface MultiplexerState {
  readonly maxActiveThreads: number;
  readonly acceptingAdmissions: boolean;
  readonly activeOrder: ReadonlyArray<ThreadId>;
  readonly queueOrder: ReadonlyArray<ThreadId>;
  readonly entries: ReadonlyMap<ThreadId, MuxThreadEntry>;
  readonly completedTurns: number;
  readonly ceilingViolations: number;
  readonly violations: SharedMuxRoutingViolationCounts;
}

export type MuxToolResult<T> =
  | ({ readonly ok: true } & T)
  | {
      readonly ok: false;
      readonly errorCode: SharedMuxRoutingViolationKind;
      readonly message: string;
      readonly concurrency: SharedMuxConcurrencyView;
    };

export interface SharedThreadMultiplexerCallbacks {
  readonly onAdmitted?: (submission: SharedMuxTurnSubmission) => Effect.Effect<void>;
  /** The pool agent was shown this turn's prompt for the first time. */
  readonly onAnnounced?: (submission: SharedMuxTurnSubmission) => Effect.Effect<void>;
  readonly onUpdate?: (input: {
    readonly submission: SharedMuxTurnSubmission;
    readonly progress: string;
    readonly status: "working" | "waiting";
    readonly at: string;
  }) => Effect.Effect<void>;
  readonly onCompleted?: (input: {
    readonly submission: SharedMuxTurnSubmission;
    readonly response: string;
    readonly summary?: string | undefined;
    readonly at: string;
  }) => Effect.Effect<void>;
  readonly onCancelled?: (input: {
    readonly submission: SharedMuxTurnSubmission;
    readonly reason: string;
    readonly wasActive: boolean;
    readonly at: string;
  }) => Effect.Effect<void>;
  readonly onFailed?: (input: {
    readonly submission: SharedMuxTurnSubmission;
    readonly errorMessage: string;
    readonly at: string;
  }) => Effect.Effect<void>;
  readonly onRoutingViolation?: (input: {
    readonly kind: SharedMuxRoutingViolationKind;
    readonly threadId: string;
    readonly detail: string;
  }) => Effect.Effect<void>;
  readonly onStateChanged?: () => Effect.Effect<void>;
}

function clampConcurrency(limit: number): number {
  const rounded = Math.round(limit);
  return Math.max(
    MIN_SHARED_BACKEND_CONCURRENCY,
    Math.min(MAX_SHARED_BACKEND_CONCURRENCY, rounded),
  );
}

function buildConcurrencyView(state: MultiplexerState): SharedMuxConcurrencyView {
  return {
    maxActiveThreads: state.maxActiveThreads,
    activeCount: state.activeOrder.length,
    queuedCount: state.queueOrder.length,
    completedCount: state.completedTurns,
    drainingOverLimit: state.activeOrder.length > state.maxActiveThreads,
    acceptingAdmissions: state.acceptingAdmissions,
  };
}

function toActiveView(entry: MuxThreadEntry): ActiveMuxThreadView {
  return {
    threadId: entry.submission.threadId,
    turnId: entry.submission.turnId,
    prompt: entry.submission.prompt,
    workingDirectory: entry.submission.workingDirectory,
    worktreePath: entry.submission.worktreePath,
    projectWorkspaceRoot: entry.submission.projectWorkspaceRoot,
    branch: entry.submission.branch,
    surface: entry.submission.surface,
    previousMessages: entry.submission.previousMessages ?? [],
    attachments: entry.submission.attachments ?? [],
    updates: entry.updates,
    submittedAt: entry.submission.submittedAt,
  };
}

function incrementViolation(
  violations: SharedMuxRoutingViolationCounts,
  kind: SharedMuxRoutingViolationKind,
): SharedMuxRoutingViolationCounts {
  switch (kind) {
    case "UNKNOWN_THREAD":
      return { ...violations, unknownThread: violations.unknownThread + 1 };
    case "THREAD_NOT_ACTIVE":
      return { ...violations, threadNotActive: violations.threadNotActive + 1 };
    case "ALREADY_COMPLETED":
      return { ...violations, alreadyCompleted: violations.alreadyCompleted + 1 };
    case "THREAD_CANCELLED":
      return { ...violations, threadCancelled: violations.threadCancelled + 1 };
    case "EMPTY_RESPONSE":
      return { ...violations, emptyResponse: violations.emptyResponse + 1 };
    case "POOL_MISMATCH":
      return { ...violations, poolMismatch: violations.poolMismatch + 1 };
  }
}

function admitFromQueue(state: MultiplexerState): {
  readonly nextState: MultiplexerState;
  readonly admitted: ReadonlyArray<SharedMuxTurnSubmission>;
} {
  if (!state.acceptingAdmissions) {
    return { nextState: state, admitted: [] };
  }
  if (state.activeOrder.length >= state.maxActiveThreads || state.queueOrder.length === 0) {
    return { nextState: state, admitted: [] };
  }

  const nextActive = [...state.activeOrder];
  const remainingQueue = [...state.queueOrder];
  const nextEntries = new Map(state.entries);
  const admitted: SharedMuxTurnSubmission[] = [];

  while (nextActive.length < state.maxActiveThreads && remainingQueue.length > 0) {
    const nextThreadId = remainingQueue.shift()!;
    const entry = nextEntries.get(nextThreadId);
    if (!entry || entry.status !== "queued") continue;
    nextActive.push(nextThreadId);
    nextEntries.set(nextThreadId, {
      ...entry,
      status: "active",
      announcedToBackend: false,
    });
    admitted.push(entry.submission);
  }

  if (admitted.length === 0) {
    return { nextState: state, admitted: [] };
  }

  const ceilingViolations =
    nextActive.length > state.maxActiveThreads
      ? state.ceilingViolations + 1
      : state.ceilingViolations;

  return {
    nextState: {
      ...state,
      activeOrder: nextActive,
      queueOrder: remainingQueue,
      entries: nextEntries,
      ceilingViolations,
    },
    admitted,
  };
}

function collectAndMarkUnannounced(state: MultiplexerState): {
  readonly nextState: MultiplexerState;
  readonly newlyAdmitted: ReadonlyArray<ActiveMuxThreadView>;
} {
  const newlyAdmitted: ActiveMuxThreadView[] = [];
  let changed = false;
  const nextEntries = new Map(state.entries);

  for (const threadId of state.activeOrder) {
    const entry = nextEntries.get(threadId);
    if (!entry || entry.status !== "active" || entry.announcedToBackend) continue;
    newlyAdmitted.push(toActiveView(entry));
    nextEntries.set(threadId, { ...entry, announcedToBackend: true });
    changed = true;
  }

  return {
    nextState: changed ? { ...state, entries: nextEntries } : state,
    newlyAdmitted,
  };
}

/** Active turns the pool agent saw for the first time in this state change. */
function newlyAnnouncedSubmissions(
  previous: MultiplexerState,
  next: MultiplexerState,
): ReadonlyArray<SharedMuxTurnSubmission> {
  if (previous.entries === next.entries) return [];
  const announced: SharedMuxTurnSubmission[] = [];
  for (const threadId of next.activeOrder) {
    const entry = next.entries.get(threadId);
    if (entry?.status !== "active" || !entry.announcedToBackend) continue;
    const before = previous.entries.get(threadId);
    if (before?.announcedToBackend && before.submission.turnId === entry.submission.turnId) {
      continue;
    }
    announced.push(entry.submission);
  }
  return announced;
}

export interface MigratedMuxTurnEntry {
  readonly submission: SharedMuxTurnSubmission;
  readonly completionDeferred: Deferred.Deferred<SharedMuxTurnOutcome>;
}

export interface SharedThreadMultiplexerShape {
  readonly poolId: SharedBackendPoolId;
  readonly instanceId: ProviderInstanceId;
  readonly submitTurn: (
    submission: SharedMuxTurnSubmission,
    existingCompletion?: Deferred.Deferred<SharedMuxTurnOutcome>,
  ) => Effect.Effect<{
    readonly phase: "active" | "queued";
    readonly queuePosition: number | null;
    readonly queueDepth: number;
    readonly completion: Deferred.Deferred<SharedMuxTurnOutcome>;
  }>;
  readonly setMaxActiveThreads: (nextLimit: number) => Effect.Effect<{
    readonly previousLimit: number;
    readonly nextLimit: number;
    readonly newlyAdmittedCount: number;
    readonly concurrency: SharedMuxConcurrencyView;
  }>;
  /**
   * Stops new external submissions to this pool.
   * - When `extractQueued` is `true` (default, used for rotation/stop), stops
   *   internal queue admissions and extracts all currently queued turns (with
   *   their original completion Deferreds) for migration or clean cancellation.
   * - When `extractQueued` is `false` (used for graceful chatMode->standard
   *   drain), leaves already-queued turns in the FIFO queue to drain cleanly
   *   through this pool with 0 dropped turns.
   */
  readonly beginDraining: (options?: { readonly extractQueued?: boolean }) => Effect.Effect<{
    readonly migratedSubmissions: ReadonlyArray<SharedMuxTurnSubmission>;
    readonly migratedEntries: ReadonlyArray<MigratedMuxTurnEntry>;
    readonly activeCount: number;
    readonly queuedCount: number;
  }>;
  readonly listActiveThreads: (options?: {
    readonly includeHistory?: boolean | undefined;
  }) => Effect.Effect<{
    readonly poolId: SharedBackendPoolId;
    readonly activeThreads: ReadonlyArray<ActiveMuxThreadView>;
    readonly concurrency: SharedMuxConcurrencyView;
  }>;
  readonly readThread: (threadId: ThreadId) => Effect.Effect<
    MuxToolResult<{
      readonly thread: ActiveMuxThreadView;
      readonly newlyAdmitted: ReadonlyArray<ActiveMuxThreadView>;
      readonly concurrency: SharedMuxConcurrencyView;
    }>
  >;
  readonly postUpdate: (input: {
    readonly threadId: ThreadId;
    readonly progress: string;
    readonly status?: "working" | "waiting" | undefined;
  }) => Effect.Effect<
    MuxToolResult<{
      readonly threadId: ThreadId;
      readonly status: "working" | "waiting";
      readonly newlyAdmitted: ReadonlyArray<ActiveMuxThreadView>;
      readonly concurrency: SharedMuxConcurrencyView;
    }>
  >;
  readonly completeThread: (input: {
    readonly threadId: ThreadId;
    readonly response: string;
    readonly summary?: string | undefined;
  }) => Effect.Effect<
    MuxToolResult<{
      readonly completedThreadId: ThreadId;
      readonly newlyAdmitted: ReadonlyArray<ActiveMuxThreadView>;
      readonly concurrency: SharedMuxConcurrencyView;
      readonly allDone: boolean;
    }>
  >;
  readonly cancelThread: (
    threadId: ThreadId,
    reason?: string,
  ) => Effect.Effect<{
    readonly cancelled: boolean;
    readonly wasActive: boolean;
    readonly activeCount: number;
    readonly queuedCount: number;
  }>;
  /** Marks all active uncompleted turns as unannounced so a fresh backend host re-dispatches them. */
  readonly markAllActiveForRedispatch: () => Effect.Effect<ReadonlyArray<ActiveMuxThreadView>>;
  /** Cleanly fails all active and queued turns (e.g., when crash retries are exhausted). */
  readonly failAllPending: (errorMessage: string) => Effect.Effect<number>;
  readonly getStatus: (options?: {
    readonly includeNewlyAdmitted?: boolean | undefined;
  }) => Effect.Effect<{
    readonly poolId: SharedBackendPoolId;
    readonly concurrency: SharedMuxConcurrencyView;
    readonly newlyAdmitted: ReadonlyArray<ActiveMuxThreadView>;
  }>;
  readonly getSnapshot: () => Effect.Effect<{
    readonly maxActiveThreads: number;
    readonly acceptingAdmissions: boolean;
    readonly activeThreadIds: ReadonlyArray<ThreadId>;
    readonly queuedThreadIds: ReadonlyArray<ThreadId>;
    readonly activeSubmissions: ReadonlyArray<SharedMuxTurnSubmission>;
    readonly queuedSubmissions: ReadonlyArray<SharedMuxTurnSubmission>;
    readonly completedTurns: number;
    readonly activeWorktreeCount: number;
    readonly ceilingViolations: number;
    readonly violations: SharedMuxRoutingViolationCounts;
    readonly threads: ReadonlyArray<SharedBackendThreadQueueState>;
  }>;
  readonly hasThread: (threadId: ThreadId) => Effect.Effect<boolean>;
  readonly getActiveTurnId: (threadId: ThreadId) => Effect.Effect<TurnId | undefined>;
}

export const makeSharedThreadMultiplexer = Effect.fn("SharedThreadMultiplexer.make")(
  function* (input: {
    readonly poolId: SharedBackendPoolId;
    readonly instanceId: ProviderInstanceId;
    readonly initialMaxActiveThreads: number;
    readonly callbacks?: SharedThreadMultiplexerCallbacks | undefined;
  }): Effect.fn.Return<SharedThreadMultiplexerShape> {
    const callbacks = input.callbacks;
    const stateRef = yield* SynchronizedRef.make<MultiplexerState>({
      maxActiveThreads: clampConcurrency(input.initialMaxActiveThreads),
      acceptingAdmissions: true,
      activeOrder: [],
      queueOrder: [],
      entries: new Map(),
      completedTurns: 0,
      ceilingViolations: 0,
      violations: {
        unknownThread: 0,
        threadNotActive: 0,
        alreadyCompleted: 0,
        threadCancelled: 0,
        emptyResponse: 0,
        poolMismatch: 0,
      },
    });

    const notifyAdmitted = (submissions: ReadonlyArray<SharedMuxTurnSubmission>) =>
      Effect.forEach(
        submissions,
        (submission) => callbacks?.onAdmitted?.(submission) ?? Effect.void,
        { discard: true },
      );

    const notifyStateChanged = () => callbacks?.onStateChanged?.() ?? Effect.void;

    const notifyAnnounced = (submissions: ReadonlyArray<SharedMuxTurnSubmission>) =>
      Effect.forEach(
        submissions,
        (submission) => callbacks?.onAnnounced?.(submission) ?? Effect.void,
        { discard: true },
      );

    /**
     * Applies a state change from a pool agent tool call and returns, beside
     * its result, the turns that call showed the agent for the first time.
     */
    const modifyAnnouncing = <A>(
      change: (state: MultiplexerState) => readonly [A, MultiplexerState],
    ) =>
      SynchronizedRef.modify(stateRef, (state) => {
        const [result, nextState] = change(state);
        return [[result, newlyAnnouncedSubmissions(state, nextState)] as const, nextState] as const;
      });

    const submitTurn: SharedThreadMultiplexerShape["submitTurn"] = Effect.fn(
      "SharedThreadMultiplexer.submitTurn",
    )(function* (submission, existingCompletion) {
      const completionDeferred =
        existingCompletion ?? (yield* Deferred.make<SharedMuxTurnOutcome>());
      type SubmitModifyResult = {
        readonly phase: "active" | "queued";
        readonly queuePosition: number | null;
        readonly queueDepth: number;
        readonly admitted: ReadonlyArray<SharedMuxTurnSubmission>;
      };
      const outcome = yield* SynchronizedRef.modify(
        stateRef,
        (state): readonly [SubmitModifyResult, MultiplexerState] => {
          const nextEntries = new Map(state.entries);
          // Remove any stale active/queued entry for the same threadId (e.g. follow-up turn).
          const filteredActive = state.activeOrder.filter((id) => id !== submission.threadId);
          const filteredQueue = state.queueOrder.filter((id) => id !== submission.threadId);

          const canAdmitImmediately =
            state.acceptingAdmissions && filteredActive.length < state.maxActiveThreads;

          if (canAdmitImmediately) {
            const nextActive = [...filteredActive, submission.threadId];
            nextEntries.set(submission.threadId, {
              submission,
              status: "active",
              announcedToBackend: false,
              updates: [],
              completionDeferred,
            });
            const nextState: MultiplexerState = {
              ...state,
              activeOrder: nextActive,
              queueOrder: filteredQueue,
              entries: nextEntries,
            };
            return [
              {
                phase: "active" as const,
                queuePosition: null,
                queueDepth: filteredQueue.length,
                admitted: [submission] as ReadonlyArray<SharedMuxTurnSubmission>,
              },
              nextState,
            ] as const;
          }

          const nextQueue = [...filteredQueue, submission.threadId];
          nextEntries.set(submission.threadId, {
            submission,
            status: "queued",
            announcedToBackend: false,
            updates: [],
            completionDeferred,
          });
          const nextState: MultiplexerState = {
            ...state,
            activeOrder: filteredActive,
            queueOrder: nextQueue,
            entries: nextEntries,
          };
          return [
            {
              phase: "queued" as const,
              queuePosition: nextQueue.length,
              queueDepth: nextQueue.length,
              admitted: [] as ReadonlyArray<SharedMuxTurnSubmission>,
            },
            nextState,
          ] as const;
        },
      );

      if (outcome.admitted.length > 0) {
        yield* notifyAdmitted(outcome.admitted);
      }
      yield* notifyStateChanged();

      return {
        phase: outcome.phase,
        queuePosition: outcome.queuePosition,
        queueDepth: outcome.queueDepth,
        completion: completionDeferred,
      };
    });

    const setMaxActiveThreads: SharedThreadMultiplexerShape["setMaxActiveThreads"] = Effect.fn(
      "SharedThreadMultiplexer.setMaxActiveThreads",
    )(function* (rawNextLimit) {
      const nextLimit = clampConcurrency(rawNextLimit);
      const result = yield* SynchronizedRef.modify(stateRef, (state) => {
        const previousLimit = state.maxActiveThreads;
        const updatedBase: MultiplexerState = {
          ...state,
          maxActiveThreads: nextLimit,
        };
        const { nextState, admitted } = admitFromQueue(updatedBase);
        return [
          {
            previousLimit,
            nextLimit,
            admitted,
            concurrency: buildConcurrencyView(nextState),
          },
          nextState,
        ] as const;
      });

      if (result.admitted.length > 0) {
        yield* notifyAdmitted(result.admitted);
      }
      yield* notifyStateChanged();

      return {
        previousLimit: result.previousLimit,
        nextLimit: result.nextLimit,
        newlyAdmittedCount: result.admitted.length,
        concurrency: result.concurrency,
      };
    });

    const beginDraining: SharedThreadMultiplexerShape["beginDraining"] = Effect.fn(
      "SharedThreadMultiplexer.beginDraining",
    )(function* (options) {
      const extractQueued = options?.extractQueued ?? true;
      const result = yield* SynchronizedRef.modify(stateRef, (state) => {
        if (!extractQueued) {
          return [
            {
              migratedSubmissions: [] as ReadonlyArray<SharedMuxTurnSubmission>,
              migratedEntries: [] as ReadonlyArray<MigratedMuxTurnEntry>,
              activeCount: state.activeOrder.length,
              queuedCount: state.queueOrder.length,
            },
            state,
          ] as const;
        }
        const migrated: SharedMuxTurnSubmission[] = [];
        const migratedEntries: MigratedMuxTurnEntry[] = [];
        const nextEntries = new Map(state.entries);
        for (const threadId of state.queueOrder) {
          const entry = nextEntries.get(threadId);
          if (entry && entry.status === "queued") {
            migrated.push(entry.submission);
            migratedEntries.push({
              submission: entry.submission,
              completionDeferred: entry.completionDeferred,
            });
            nextEntries.delete(threadId);
          }
        }
        const nextState: MultiplexerState = {
          ...state,
          acceptingAdmissions: false,
          queueOrder: [],
          entries: nextEntries,
        };
        return [
          {
            migratedSubmissions: migrated as ReadonlyArray<SharedMuxTurnSubmission>,
            migratedEntries: migratedEntries as ReadonlyArray<MigratedMuxTurnEntry>,
            activeCount: nextState.activeOrder.length,
            queuedCount: nextState.queueOrder.length,
          },
          nextState,
        ] as const;
      });
      yield* notifyStateChanged();
      return result;
    });

    const listActiveThreads: SharedThreadMultiplexerShape["listActiveThreads"] = Effect.fn(
      "SharedThreadMultiplexer.listActiveThreads",
    )(function* (options) {
      const includeHistory = options?.includeHistory ?? true;
      const [listed, announced] = yield* modifyAnnouncing((state) => {
        const nextEntries = new Map(state.entries);
        const activeThreads: ActiveMuxThreadView[] = [];
        let changed = false;
        for (const threadId of state.activeOrder) {
          const entry = nextEntries.get(threadId);
          if (!entry || entry.status !== "active") continue;
          const view = toActiveView(entry);
          activeThreads.push(includeHistory ? view : { ...view, previousMessages: [] });
          if (!entry.announcedToBackend) {
            nextEntries.set(threadId, { ...entry, announcedToBackend: true });
            changed = true;
          }
        }
        const nextState = changed ? { ...state, entries: nextEntries } : state;
        return [
          {
            poolId: input.poolId,
            activeThreads,
            concurrency: buildConcurrencyView(nextState),
          },
          nextState,
        ] as const;
      });
      yield* notifyAnnounced(announced);
      return listed;
    });

    const recordViolation = (
      kind: SharedMuxRoutingViolationKind,
      threadId: string,
      detail: string,
    ) => callbacks?.onRoutingViolation?.({ kind, threadId, detail }) ?? Effect.void;

    const readThread: SharedThreadMultiplexerShape["readThread"] = Effect.fn(
      "SharedThreadMultiplexer.readThread",
    )(function* (threadId) {
      type ReadModifyResult =
        | {
            readonly violation: {
              readonly kind: SharedMuxRoutingViolationKind;
              readonly message: string;
            };
            readonly concurrency: SharedMuxConcurrencyView;
          }
        | {
            readonly violation: undefined;
            readonly thread: ActiveMuxThreadView;
            readonly newlyAdmitted: ReadonlyArray<ActiveMuxThreadView>;
            readonly concurrency: SharedMuxConcurrencyView;
          };
      const [modified, announced] = yield* modifyAnnouncing(
        (state): readonly [ReadModifyResult, MultiplexerState] => {
          const entry = state.entries.get(threadId);
          if (!entry) {
            const nextState: MultiplexerState = {
              ...state,
              violations: incrementViolation(state.violations, "UNKNOWN_THREAD"),
            };
            return [
              {
                violation: {
                  kind: "UNKNOWN_THREAD" as const,
                  message: `Unknown thread '${threadId}' in pool '${input.poolId}'.`,
                },
                concurrency: buildConcurrencyView(nextState),
              },
              nextState,
            ] as const;
          }
          if (entry.status !== "active") {
            const kind: SharedMuxRoutingViolationKind =
              entry.status === "completed"
                ? "ALREADY_COMPLETED"
                : entry.status === "cancelled"
                  ? "THREAD_CANCELLED"
                  : "THREAD_NOT_ACTIVE";
            const nextState: MultiplexerState = {
              ...state,
              violations: incrementViolation(state.violations, kind),
            };
            return [
              {
                violation: {
                  kind,
                  message: `Thread '${threadId}' is '${entry.status}', not active.`,
                },
                concurrency: buildConcurrencyView(nextState),
              },
              nextState,
            ] as const;
          }

          const nextEntries = new Map(state.entries);
          if (!entry.announcedToBackend) {
            nextEntries.set(threadId, { ...entry, announcedToBackend: true });
          }
          const baseState = !entry.announcedToBackend ? { ...state, entries: nextEntries } : state;
          const { nextState, newlyAdmitted } = collectAndMarkUnannounced(baseState);
          return [
            {
              violation: undefined,
              thread: toActiveView(entry),
              newlyAdmitted,
              concurrency: buildConcurrencyView(nextState),
            },
            nextState,
          ] as const;
        },
      );

      if (modified.violation !== undefined) {
        yield* recordViolation(modified.violation.kind, threadId, modified.violation.message);
        return {
          ok: false as const,
          errorCode: modified.violation.kind,
          message: modified.violation.message,
          concurrency: modified.concurrency,
        };
      }

      yield* notifyAnnounced(announced);
      return {
        ok: true as const,
        thread: modified.thread,
        newlyAdmitted: modified.newlyAdmitted,
        concurrency: modified.concurrency,
      };
    });

    const postUpdate: SharedThreadMultiplexerShape["postUpdate"] = Effect.fn(
      "SharedThreadMultiplexer.postUpdate",
    )(function* (updateInput) {
      const at = DateTime.formatIso(yield* DateTime.now);
      const status = updateInput.status ?? "working";
      type PostUpdateModifyResult =
        | {
            readonly violation: {
              readonly kind: SharedMuxRoutingViolationKind;
              readonly message: string;
            };
            readonly concurrency: SharedMuxConcurrencyView;
          }
        | {
            readonly violation: undefined;
            readonly submission: SharedMuxTurnSubmission;
            readonly newlyAdmitted: ReadonlyArray<ActiveMuxThreadView>;
            readonly concurrency: SharedMuxConcurrencyView;
          };
      const [modified, announced] = yield* modifyAnnouncing(
        (state): readonly [PostUpdateModifyResult, MultiplexerState] => {
          const entry = state.entries.get(updateInput.threadId);
          if (!entry) {
            const nextState: MultiplexerState = {
              ...state,
              violations: incrementViolation(state.violations, "UNKNOWN_THREAD"),
            };
            return [
              {
                violation: {
                  kind: "UNKNOWN_THREAD" as const,
                  message: `Unknown thread '${updateInput.threadId}' in pool '${input.poolId}'.`,
                },
                concurrency: buildConcurrencyView(nextState),
              },
              nextState,
            ] as const;
          }
          if (entry.status !== "active") {
            const kind: SharedMuxRoutingViolationKind =
              entry.status === "completed"
                ? "ALREADY_COMPLETED"
                : entry.status === "cancelled"
                  ? "THREAD_CANCELLED"
                  : "THREAD_NOT_ACTIVE";
            const nextState: MultiplexerState = {
              ...state,
              violations: incrementViolation(state.violations, kind),
            };
            return [
              {
                violation: {
                  kind,
                  message: `Cannot post update to thread '${updateInput.threadId}' in state '${entry.status}'.`,
                },
                concurrency: buildConcurrencyView(nextState),
              },
              nextState,
            ] as const;
          }

          const nextEntries = new Map(state.entries);
          nextEntries.set(updateInput.threadId, {
            ...entry,
            announcedToBackend: true,
            updates: [...entry.updates, { progress: updateInput.progress, status, at }],
          });
          const { nextState, newlyAdmitted } = collectAndMarkUnannounced({
            ...state,
            entries: nextEntries,
          });
          return [
            {
              violation: undefined,
              submission: entry.submission,
              newlyAdmitted,
              concurrency: buildConcurrencyView(nextState),
            },
            nextState,
          ] as const;
        },
      );

      if (modified.violation !== undefined) {
        yield* recordViolation(
          modified.violation.kind,
          updateInput.threadId,
          modified.violation.message,
        );
        return {
          ok: false as const,
          errorCode: modified.violation.kind,
          message: modified.violation.message,
          concurrency: modified.concurrency,
        };
      }

      yield* (
        callbacks?.onUpdate?.({
          submission: modified.submission,
          progress: updateInput.progress,
          status,
          at,
        }) ?? Effect.void
      );
      yield* notifyAnnounced(announced);

      return {
        ok: true as const,
        threadId: updateInput.threadId,
        status,
        newlyAdmitted: modified.newlyAdmitted,
        concurrency: modified.concurrency,
      };
    });

    const completeThread: SharedThreadMultiplexerShape["completeThread"] = Effect.fn(
      "SharedThreadMultiplexer.completeThread",
    )(function* (completeInput) {
      const at = DateTime.formatIso(yield* DateTime.now);
      const trimmedResponse = completeInput.response.trim();

      type CompleteModifyResult =
        | {
            readonly violation: {
              readonly kind: SharedMuxRoutingViolationKind;
              readonly message: string;
            };
            readonly concurrency: SharedMuxConcurrencyView;
          }
        | {
            readonly violation: undefined;
            readonly entry: MuxThreadEntry;
            readonly admitted: ReadonlyArray<SharedMuxTurnSubmission>;
            readonly newlyAdmitted: ReadonlyArray<ActiveMuxThreadView>;
            readonly concurrency: SharedMuxConcurrencyView;
            readonly allDone: boolean;
          };
      const [modified, announced] = yield* modifyAnnouncing(
        (state): readonly [CompleteModifyResult, MultiplexerState] => {
          const entry = state.entries.get(completeInput.threadId);
          if (!entry) {
            const nextState: MultiplexerState = {
              ...state,
              violations: incrementViolation(state.violations, "UNKNOWN_THREAD"),
            };
            return [
              {
                violation: {
                  kind: "UNKNOWN_THREAD" as const,
                  message: `Unknown thread '${completeInput.threadId}' in pool '${input.poolId}'.`,
                },
                concurrency: buildConcurrencyView(nextState),
              },
              nextState,
            ] as const;
          }
          if (entry.status !== "active") {
            const kind: SharedMuxRoutingViolationKind =
              entry.status === "completed"
                ? "ALREADY_COMPLETED"
                : entry.status === "cancelled"
                  ? "THREAD_CANCELLED"
                  : "THREAD_NOT_ACTIVE";
            const nextState: MultiplexerState = {
              ...state,
              violations: incrementViolation(state.violations, kind),
            };
            return [
              {
                violation: {
                  kind,
                  message: `Cannot complete thread '${completeInput.threadId}' in state '${entry.status}'.`,
                },
                concurrency: buildConcurrencyView(nextState),
              },
              nextState,
            ] as const;
          }
          if (trimmedResponse.length === 0) {
            const nextState: MultiplexerState = {
              ...state,
              violations: incrementViolation(state.violations, "EMPTY_RESPONSE"),
            };
            return [
              {
                violation: {
                  kind: "EMPTY_RESPONSE" as const,
                  message: `Cannot complete thread '${completeInput.threadId}' with an empty response.`,
                },
                concurrency: buildConcurrencyView(nextState),
              },
              nextState,
            ] as const;
          }

          const nextEntries = new Map(state.entries);
          nextEntries.set(completeInput.threadId, {
            ...entry,
            status: "completed",
          });
          const baseAfterComplete: MultiplexerState = {
            ...state,
            activeOrder: state.activeOrder.filter((id) => id !== completeInput.threadId),
            entries: nextEntries,
            completedTurns: state.completedTurns + 1,
          };
          const { nextState: afterAdmit, admitted } = admitFromQueue(baseAfterComplete);
          const { nextState: finalState, newlyAdmitted } = collectAndMarkUnannounced(afterAdmit);
          const concurrency = buildConcurrencyView(finalState);

          return [
            {
              violation: undefined,
              entry,
              admitted,
              newlyAdmitted,
              concurrency,
              allDone: concurrency.activeCount === 0 && concurrency.queuedCount === 0,
            },
            finalState,
          ] as const;
        },
      );

      if (modified.violation !== undefined) {
        yield* recordViolation(
          modified.violation.kind,
          completeInput.threadId,
          modified.violation.message,
        );
        return {
          ok: false as const,
          errorCode: modified.violation.kind,
          message: modified.violation.message,
          concurrency: modified.concurrency,
        };
      }

      yield* Deferred.succeed(modified.entry.completionDeferred, {
        status: "completed",
        response: completeInput.response,
        ...(completeInput.summary !== undefined ? { summary: completeInput.summary } : {}),
      });
      yield* (
        callbacks?.onCompleted?.({
          submission: modified.entry.submission,
          response: completeInput.response,
          ...(completeInput.summary !== undefined ? { summary: completeInput.summary } : {}),
          at,
        }) ?? Effect.void
      );
      if (modified.admitted.length > 0) {
        yield* notifyAdmitted(modified.admitted);
      }
      yield* notifyAnnounced(announced);
      yield* notifyStateChanged();

      return {
        ok: true as const,
        completedThreadId: completeInput.threadId,
        newlyAdmitted: modified.newlyAdmitted,
        concurrency: modified.concurrency,
        allDone: modified.allDone,
      };
    });

    const cancelThread: SharedThreadMultiplexerShape["cancelThread"] = Effect.fn(
      "SharedThreadMultiplexer.cancelThread",
    )(function* (threadId, reason = "Cancelled by user") {
      const at = DateTime.formatIso(yield* DateTime.now);
      type CancelModifyResult = {
        readonly cancelled: boolean;
        readonly wasActive: boolean;
        readonly entry: MuxThreadEntry | undefined;
        readonly admitted: ReadonlyArray<SharedMuxTurnSubmission>;
        readonly activeCount: number;
        readonly queuedCount: number;
      };
      const modified = yield* SynchronizedRef.modify(
        stateRef,
        (state): readonly [CancelModifyResult, MultiplexerState] => {
          const entry = state.entries.get(threadId);
          if (!entry || (entry.status !== "active" && entry.status !== "queued")) {
            return [
              {
                cancelled: false,
                wasActive: false,
                entry: undefined,
                admitted: [] as ReadonlyArray<SharedMuxTurnSubmission>,
                activeCount: state.activeOrder.length,
                queuedCount: state.queueOrder.length,
              },
              state,
            ] as const;
          }

          const wasActive = entry.status === "active";
          const nextEntries = new Map(state.entries);
          nextEntries.set(threadId, {
            ...entry,
            status: "cancelled",
          });
          const baseAfterCancel: MultiplexerState = {
            ...state,
            activeOrder: state.activeOrder.filter((id) => id !== threadId),
            queueOrder: state.queueOrder.filter((id) => id !== threadId),
            entries: nextEntries,
          };
          const { nextState, admitted } = admitFromQueue(baseAfterCancel);
          return [
            {
              cancelled: true,
              wasActive,
              entry,
              admitted,
              activeCount: nextState.activeOrder.length,
              queuedCount: nextState.queueOrder.length,
            },
            nextState,
          ] as const;
        },
      );

      if (modified.cancelled && modified.entry !== undefined) {
        yield* Deferred.succeed(modified.entry.completionDeferred, {
          status: "interrupted",
          reason,
        });
        yield* (
          callbacks?.onCancelled?.({
            submission: modified.entry.submission,
            reason,
            wasActive: modified.wasActive,
            at,
          }) ?? Effect.void
        );
        if (modified.admitted.length > 0) {
          yield* notifyAdmitted(modified.admitted);
        }
        yield* notifyStateChanged();
      }

      return {
        cancelled: modified.cancelled,
        wasActive: modified.wasActive,
        activeCount: modified.activeCount,
        queuedCount: modified.queuedCount,
      };
    });

    const markAllActiveForRedispatch: SharedThreadMultiplexerShape["markAllActiveForRedispatch"] =
      Effect.fn("SharedThreadMultiplexer.markAllActiveForRedispatch")(function* () {
        return yield* SynchronizedRef.modify(stateRef, (state) => {
          const nextEntries = new Map(state.entries);
          const views: ActiveMuxThreadView[] = [];
          for (const threadId of state.activeOrder) {
            const entry = nextEntries.get(threadId);
            if (!entry || entry.status !== "active") continue;
            nextEntries.set(threadId, { ...entry, announcedToBackend: false });
            views.push(toActiveView(entry));
          }
          return [views, { ...state, entries: nextEntries }] as const;
        });
      });

    const failAllPending: SharedThreadMultiplexerShape["failAllPending"] = Effect.fn(
      "SharedThreadMultiplexer.failAllPending",
    )(function* (errorMessage) {
      const at = DateTime.formatIso(yield* DateTime.now);
      const failedEntries = yield* SynchronizedRef.modify(stateRef, (state) => {
        const nextEntries = new Map(state.entries);
        const pending: MuxThreadEntry[] = [];
        for (const threadId of [...state.activeOrder, ...state.queueOrder]) {
          const entry = nextEntries.get(threadId);
          if (!entry || (entry.status !== "active" && entry.status !== "queued")) continue;
          pending.push(entry);
          nextEntries.set(threadId, { ...entry, status: "failed" });
        }
        const nextState: MultiplexerState = {
          ...state,
          acceptingAdmissions: false,
          activeOrder: [],
          queueOrder: [],
          entries: nextEntries,
        };
        return [pending, nextState] as const;
      });

      for (const entry of failedEntries) {
        yield* Deferred.succeed(entry.completionDeferred, {
          status: "failed",
          errorMessage,
        });
        yield* (
          callbacks?.onFailed?.({
            submission: entry.submission,
            errorMessage,
            at,
          }) ?? Effect.void
        );
      }

      if (failedEntries.length > 0) {
        yield* notifyStateChanged();
      }
      return failedEntries.length;
    });

    const getStatus: SharedThreadMultiplexerShape["getStatus"] = Effect.fn(
      "SharedThreadMultiplexer.getStatus",
    )(function* (options) {
      const includeNewlyAdmitted = options?.includeNewlyAdmitted ?? true;
      const [status, announced] = yield* modifyAnnouncing((state) => {
        if (!includeNewlyAdmitted) {
          return [
            {
              poolId: input.poolId,
              concurrency: buildConcurrencyView(state),
              newlyAdmitted: [] as ReadonlyArray<ActiveMuxThreadView>,
            },
            state,
          ] as const;
        }
        const { nextState, newlyAdmitted } = collectAndMarkUnannounced(state);
        return [
          {
            poolId: input.poolId,
            concurrency: buildConcurrencyView(nextState),
            newlyAdmitted,
          },
          nextState,
        ] as const;
      });
      yield* notifyAnnounced(announced);
      return status;
    });

    const getSnapshot: SharedThreadMultiplexerShape["getSnapshot"] = Effect.fn(
      "SharedThreadMultiplexer.getSnapshot",
    )(function* () {
      const state = yield* SynchronizedRef.get(stateRef);
      const activeSubmissions: SharedMuxTurnSubmission[] = [];
      const queuedSubmissions: SharedMuxTurnSubmission[] = [];
      const threads: SharedBackendThreadQueueState[] = [];
      const worktreeSet = new Set<string>();
      const queueDepth = state.queueOrder.length;
      const activePhase = state.acceptingAdmissions ? ("active" as const) : ("draining" as const);

      for (const threadId of state.activeOrder) {
        const entry = state.entries.get(threadId);
        if (!entry || entry.status !== "active") continue;
        activeSubmissions.push(entry.submission);
        worktreeSet.add(entry.submission.workingDirectory);
        threads.push({
          threadId,
          poolId: input.poolId,
          instanceId: input.instanceId,
          phase: activePhase,
          queuePosition: null,
          queueDepth,
          workingDirectory: entry.submission.workingDirectory,
          worktreePath: entry.submission.worktreePath,
          branch: entry.submission.branch,
        });
      }

      for (let index = 0; index < state.queueOrder.length; index += 1) {
        const threadId = state.queueOrder[index]!;
        const entry = state.entries.get(threadId);
        if (!entry || entry.status !== "queued") continue;
        queuedSubmissions.push(entry.submission);
        worktreeSet.add(entry.submission.workingDirectory);
        threads.push({
          threadId,
          poolId: input.poolId,
          instanceId: input.instanceId,
          phase: "queued",
          queuePosition: index + 1,
          queueDepth,
          workingDirectory: entry.submission.workingDirectory,
          worktreePath: entry.submission.worktreePath,
          branch: entry.submission.branch,
        });
      }

      return {
        maxActiveThreads: state.maxActiveThreads,
        acceptingAdmissions: state.acceptingAdmissions,
        activeThreadIds: state.activeOrder,
        queuedThreadIds: state.queueOrder,
        activeSubmissions,
        queuedSubmissions,
        completedTurns: state.completedTurns,
        activeWorktreeCount: worktreeSet.size,
        ceilingViolations: state.ceilingViolations,
        violations: state.violations,
        threads,
      };
    });

    const hasThread: SharedThreadMultiplexerShape["hasThread"] = Effect.fn(
      "SharedThreadMultiplexer.hasThread",
    )(function* (threadId) {
      const state = yield* SynchronizedRef.get(stateRef);
      const entry = state.entries.get(threadId);
      return entry !== undefined && (entry.status === "active" || entry.status === "queued");
    });

    const getActiveTurnId: SharedThreadMultiplexerShape["getActiveTurnId"] = Effect.fn(
      "SharedThreadMultiplexer.getActiveTurnId",
    )(function* (threadId) {
      const state = yield* SynchronizedRef.get(stateRef);
      const entry = state.entries.get(threadId);
      if (!entry || (entry.status !== "active" && entry.status !== "queued")) {
        return undefined;
      }
      return entry.submission.turnId;
    });

    return {
      poolId: input.poolId,
      instanceId: input.instanceId,
      submitTurn,
      setMaxActiveThreads,
      beginDraining,
      listActiveThreads,
      readThread,
      postUpdate,
      completeThread,
      cancelThread,
      markAllActiveForRedispatch,
      failAllPending,
      getStatus,
      getSnapshot,
      hasThread,
      getActiveTurnId,
    };
  },
);
