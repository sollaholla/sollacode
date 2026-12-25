import {
  deferredThreadCommandChanges,
  projectDeferredThreadSnapshot,
  rememberThreadShells,
} from "../operations/deferredThreadCommandState.ts";
import { DeferredThreadCommandStore } from "../platform/persistence.ts";
import {
  ORCHESTRATION_WS_METHODS,
  type EnvironmentId,
  type OrchestrationShellSnapshot,
  type OrchestrationShellStreamItem,
  type ServerConfig,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, type AtomRegistry } from "effect/unstable/reactivity";

import { EnvironmentRegistry } from "../connection/registry.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  connectionProjectionPhase,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import { EnvironmentCacheStore } from "../platform/persistence.ts";
import { subscribeDynamic } from "../rpc/client.ts";
import { DEFAULT_SHELL_SNAPSHOT_TIMEOUT_MS, ShellSnapshotLoader } from "./shellSnapshotHttp.ts";
import { applyShellPendingWorkItem, applyShellStreamEvent } from "./shellReducer.ts";
import type { EnvironmentCatalogState } from "./connections.ts";
import { followStreamInEnvironment } from "./runtime.ts";

export type EnvironmentShellStatus = "empty" | "cached" | "synchronizing" | "live";

export interface EnvironmentShellState {
  readonly snapshot: Option.Option<OrchestrationShellSnapshot>;
  readonly status: EnvironmentShellStatus;
  readonly error: Option.Option<string>;
}

const EMPTY_SHELL_STATE: EnvironmentShellState = {
  snapshot: Option.none(),
  status: "empty",
  error: Option.none(),
};

function shellStatusForSnapshot(
  snapshot: Option.Option<OrchestrationShellSnapshot>,
): EnvironmentShellStatus {
  return Option.isSome(snapshot) ? "cached" : "empty";
}

/** How long an attempt to load the chat list may take before a new one replaces it. */
const SYNCHRONIZATION_DEADLINE = Duration.seconds(15);
/**
 * An attempt that ran out of time is followed by one with twice as long, up to
 * this many times the usual. On a slow link or a busy computer, equal attempts
 * would each be cancelled at the same point and the list would never load.
 */
const MAX_SYNC_PATIENCE = 4;

const SHELL_SYNCHRONIZATION_ERROR_MESSAGE = "Could not synchronize environment data.";

export const makeEnvironmentShellState = Effect.fn("EnvironmentShellState.make")(function* (
  expectedSequence: Stream.Stream<number> = Stream.never,
) {
  const supervisor = yield* EnvironmentSupervisor;
  const cache = yield* EnvironmentCacheStore;
  const snapshotLoader = yield* ShellSnapshotLoader;
  const environmentId = supervisor.target.environmentId;
  const cachedSnapshot = yield* cache.loadShell(environmentId).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not load cached environment shell.").pipe(
        Effect.annotateLogs({
          environmentId,
          ...safeErrorLogAttributes(error),
        }),
        Effect.as(Option.none<OrchestrationShellSnapshot>()),
      ),
    ),
  );
  const state = yield* SubscriptionRef.make<EnvironmentShellState>({
    snapshot: cachedSnapshot,
    status: shellStatusForSnapshot(cachedSnapshot),
    error: Option.none(),
  });
  const awaitingCompletion = yield* Ref.make(false);
  // The shell stream and supervisor state are consumed concurrently. Track the
  // generation that actually reached its completion marker so a delayed state
  // notification from the same connection cannot put the shell back into a
  // permanent synchronizing state.
  const synchronizedGeneration = yield* Ref.make(Option.none<number>());
  const resubscribeRequests = yield* Queue.sliding<void>(1);
  /** Carries each attempt's patience. */
  const subscriptionAttempts = yield* Queue.sliding<number>(1);
  const syncPatience = yield* Ref.make(1);
  const persistence = yield* Queue.sliding<OrchestrationShellSnapshot>(1);

  const persist = Effect.fn("EnvironmentShellState.persist")(function* (
    snapshot: OrchestrationShellSnapshot,
  ) {
    yield* cache.saveShell(environmentId, snapshot).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not persist environment shell cache.").pipe(
          Effect.annotateLogs({
            environmentId,
            ...safeErrorLogAttributes(error),
          }),
        ),
      ),
    );
  });

  yield* Stream.fromQueue(persistence).pipe(
    Stream.debounce("500 millis"),
    Stream.runForEach(persist),
    Effect.forkScoped,
  );

  const setDisconnected = Ref.set(awaitingCompletion, false).pipe(
    Effect.andThen(
      SubscriptionRef.update(state, (current) => ({
        ...current,
        status: shellStatusForSnapshot(current.snapshot),
      })),
    ),
  );
  const setSynchronizing = SubscriptionRef.update(state, (current) => ({
    ...current,
    status: "synchronizing" as const,
    error: Option.none(),
  }));
  const markCurrentGenerationSynchronized = SubscriptionRef.get(supervisor.state).pipe(
    Effect.flatMap((connectionState) =>
      Ref.set(synchronizedGeneration, Option.some(connectionState.generation)),
    ),
    Effect.andThen(Ref.set(syncPatience, 1)),
  );
  const setConnectionSynchronizing = (connectionState: SupervisorConnectionState) =>
    Ref.get(synchronizedGeneration).pipe(
      Effect.flatMap((completed) =>
        Option.isSome(completed) && completed.value === connectionState.generation
          ? Effect.void
          : setSynchronizing,
      ),
    );
  const setReady = (connectionState: SupervisorConnectionState) =>
    Ref.get(synchronizedGeneration).pipe(
      Effect.flatMap((completed) =>
        SubscriptionRef.update(state, (current) => ({
          ...current,
          status:
            Option.isSome(completed) &&
            completed.value === connectionState.generation &&
            Option.isSome(current.snapshot)
              ? ("live" as const)
              : ("synchronizing" as const),
          error: Option.none(),
        })),
      ),
    );
  const setStreamError = (error: unknown) =>
    Ref.set(awaitingCompletion, false).pipe(
      Effect.andThen(Effect.logWarning("Could not synchronize the environment shell.")),
      Effect.annotateLogs({
        environmentId,
        ...safeErrorLogAttributes(error),
      }),
      Effect.andThen(
        SubscriptionRef.update(state, (current) => ({
          ...current,
          status: shellStatusForSnapshot(current.snapshot),
          error: Option.some(SHELL_SYNCHRONIZATION_ERROR_MESSAGE),
        })),
      ),
    );

  type ShellDeltaItem = Exclude<
    OrchestrationShellStreamItem,
    { readonly kind: "snapshot" | "synchronized" | "resync-required" }
  >;

  const applyDeltas = Effect.fn("EnvironmentShellState.applyDeltas")(function* (
    items: ReadonlyArray<ShellDeltaItem>,
  ) {
    if (items.length === 0) {
      return;
    }

    const current = yield* SubscriptionRef.get(state);
    if (Option.isNone(current.snapshot)) {
      return;
    }

    let nextSnapshot = current.snapshot.value;
    for (const item of items) {
      // Pending-work items carry no sequence and must not be gated on one:
      // they report scheduler transitions the event log never recorded, so
      // there is no position for them to be "behind".
      if (item.kind === "thread-pending-work") {
        nextSnapshot = applyShellPendingWorkItem(nextSnapshot, item);
      } else if (item.sequence > nextSnapshot.snapshotSequence) {
        nextSnapshot = applyShellStreamEvent(nextSnapshot, item);
      }
    }

    const waiting = yield* Ref.get(awaitingCompletion);
    const nextStatus: EnvironmentShellStatus = waiting ? "synchronizing" : "live";
    if (!waiting) {
      yield* markCurrentGenerationSynchronized;
    }
    if (
      nextSnapshot === current.snapshot.value &&
      current.status === nextStatus &&
      Option.isNone(current.error)
    ) {
      return;
    }
    yield* SubscriptionRef.set(state, {
      snapshot: Option.some(nextSnapshot),
      status: nextStatus,
      error: Option.none(),
    });
    yield* Queue.offer(persistence, nextSnapshot);
  });

  const applyItem = Effect.fn("EnvironmentShellState.applyItem")(function* (
    item: OrchestrationShellStreamItem,
  ) {
    if (item.kind === "resync-required") {
      yield* Ref.set(synchronizedGeneration, Option.none());
      yield* setSynchronizing;
      yield* Queue.offer(resubscribeRequests, undefined);
      return;
    }

    if (item.kind === "synchronized") {
      yield* Ref.set(awaitingCompletion, false);
      yield* markCurrentGenerationSynchronized;
      yield* SubscriptionRef.update(state, (current) =>
        Option.isSome(current.snapshot)
          ? { ...current, status: "live" as const, error: Option.none() }
          : current,
      );
      return;
    }

    if (item.kind === "snapshot") {
      const waiting = yield* Ref.get(awaitingCompletion);
      if (!waiting) {
        yield* markCurrentGenerationSynchronized;
      }
      yield* SubscriptionRef.set(state, {
        snapshot: Option.some(item.snapshot),
        status: waiting ? "synchronizing" : "live",
        error: Option.none(),
      });
      yield* Queue.offer(persistence, item.snapshot);
      return;
    }

    yield* applyDeltas([item]);
  });

  // Control items (snapshot / synchronized / resync-required) must stay
  // ordered relative to the delta items around them, so a chunk flushes
  // pending deltas before each control item and once more at the end.
  const applyChunk = Effect.fn("EnvironmentShellState.applyChunk")(function* (
    items: ReadonlyArray<OrchestrationShellStreamItem>,
  ) {
    let pending: Array<ShellDeltaItem> = [];
    for (const item of items) {
      if (
        item.kind !== "snapshot" &&
        item.kind !== "synchronized" &&
        item.kind !== "resync-required"
      ) {
        pending.push(item);
        continue;
      }
      yield* applyDeltas(pending);
      pending = [];
      yield* applyItem(item);
    }
    yield* applyDeltas(pending);
  });
  const applyNaturalChunk = Effect.fn("EnvironmentShellState.applyNaturalChunk")(function* (
    items: ReadonlyArray<OrchestrationShellStreamItem>,
  ) {
    for (let offset = 0; offset < items.length; offset += 100) {
      yield* applyChunk(items.slice(offset, offset + 100));
      if (offset + 100 < items.length) {
        yield* Effect.yieldNow;
      }
    }
  });

  // See threads.ts: foreground wakeups repair a dropped or zombie live
  // stream, but only while the stream is not demonstrably healthy so a
  // healthy shell never reloads its snapshot on every app activation.
  const wakeups = yield* Effect.serviceOption(ConnectionWakeups.ConnectionWakeups);
  const foregroundResubscriptions: Stream.Stream<unknown> = Option.match(wakeups, {
    onNone: () => Stream.never,
    onSome: (service) =>
      service.changes.pipe(
        Stream.filter((reason) => reason === "application-active"),
        Stream.filterEffect(() =>
          SubscriptionRef.get(state).pipe(Effect.map((current) => current.status !== "live")),
        ),
      ),
  });

  yield* Stream.fromQueue(subscriptionAttempts).pipe(
    // Only the newest attempt is timed, each with its own patience.
    Stream.switchMap((patience) =>
      Stream.fromEffect(Effect.sleep(Duration.times(SYNCHRONIZATION_DEADLINE, patience))),
    ),
    Stream.runForEach(
      Effect.fn("EnvironmentShellState.checkSynchronization")(function* () {
        const current = yield* SubscriptionRef.get(state);
        const session = yield* SubscriptionRef.get(supervisor.session);
        if (current.status !== "synchronizing" || Option.isNone(session)) return;
        yield* Effect.logWarning("Chat list synchronization did not complete. Resubscribing.").pipe(
          Effect.annotateLogs({
            environmentId,
            snapshotSequence: Option.getOrUndefined(
              Option.map(current.snapshot, (snapshot) => snapshot.snapshotSequence),
            ),
          }),
        );
        yield* Queue.offer(resubscribeRequests, undefined);
      }),
    ),
    Effect.forkScoped,
  );

  yield* expectedSequence.pipe(
    Stream.debounce("3 seconds"),
    Stream.runForEach(
      Effect.fn("EnvironmentShellState.checkCommandReceipt")(function* (sequence) {
        const current = yield* SubscriptionRef.get(state);
        const snapshotSequence = Option.getOrUndefined(
          Option.map(current.snapshot, (snapshot) => snapshot.snapshotSequence),
        );
        if (snapshotSequence !== undefined && snapshotSequence >= sequence) return;
        yield* Effect.logWarning(
          "Chat list is behind an acknowledged command. Resubscribing.",
        ).pipe(Effect.annotateLogs({ environmentId, snapshotSequence, commandSequence: sequence }));
        yield* Queue.offer(resubscribeRequests, undefined);
      }),
    ),
    Effect.forkScoped,
  );

  const onSubscriptionEnd = Effect.fn("EnvironmentShellState.onEnd")(function* () {
    yield* Effect.sleep("1 second");
    yield* Effect.logWarning("Chat list subscription ended. Resubscribing.").pipe(
      Effect.annotateLogs({ environmentId }),
    );
    yield* Queue.offer(resubscribeRequests, undefined);
  });

  yield* setSynchronizing;
  yield* Effect.forkScoped(
    subscribeDynamic(
      ORCHESTRATION_WS_METHODS.subscribeShell,
      Effect.fn("EnvironmentShellState.makeSubscribeInput")(function* (session) {
        const config = yield* session.initialConfig.pipe(
          Effect.map(Option.some),
          Effect.orElseSucceed(() => Option.none()),
        );
        const supportsCompletionMarker = Option.match(config, {
          onNone: () => false,
          onSome: (value) => value.shellResumeCompletionMarker === true,
        });
        // Opt into pending-work corrections only where the server can send
        // them; asking an older one would just be ignored, and its stream never
        // carries an item this build could not decode either way.
        const supportsPendingWorkUpdates = Option.match(config, {
          onNone: () => false,
          onSome: (value) => value.shellPendingWorkUpdates === true,
        });
        const pendingWorkInput = supportsPendingWorkUpdates
          ? { requestPendingWorkUpdates: true as const }
          : {};
        yield* Ref.set(synchronizedGeneration, Option.none());
        yield* Ref.set(awaitingCompletion, supportsCompletionMarker);
        yield* setSynchronizing;
        const patience = yield* Ref.getAndUpdate(syncPatience, (current) =>
          Math.min(current * 2, MAX_SYNC_PATIENCE),
        );
        yield* Queue.offer(subscriptionAttempts, patience);

        const prepared = yield* SubscriptionRef.get(supervisor.prepared).pipe(
          Effect.flatMap(
            Option.match({
              onSome: (value) => Effect.succeed(Option.some(value)),
              onNone: () =>
                SubscriptionRef.changes(supervisor.prepared).pipe(
                  Stream.filter(Option.isSome),
                  Stream.map((value) => value.value),
                  Stream.runHead,
                ),
            }),
          ),
          Effect.timeoutOption("5 seconds"),
          Effect.map(Option.flatten),
        );
        const httpSnapshot = Option.isSome(prepared)
          ? yield* snapshotLoader.load(prepared.value, DEFAULT_SHELL_SNAPSHOT_TIMEOUT_MS * patience)
          : Option.none();
        if (Option.isSome(httpSnapshot)) {
          yield* applyItem({ kind: "snapshot", snapshot: httpSnapshot.value });
          return {
            afterSequence: httpSnapshot.value.snapshotSequence,
            ...(supportsCompletionMarker ? { requestCompletionMarker: true as const } : {}),
            ...pendingWorkInput,
          };
        }

        return {
          ...(supportsCompletionMarker ? { requestCompletionMarker: true as const } : {}),
          ...pendingWorkInput,
        };
      }),
      {
        onExpectedFailure: (cause) => setStreamError(Cause.squash(cause)),
        retryExpectedFailureAfter: "250 millis",
        onEnd: onSubscriptionEnd(),
        resubscribe: Stream.merge(
          Stream.fromQueue(resubscribeRequests) as Stream.Stream<unknown>,
          foregroundResubscriptions,
        ),
      },
    ).pipe(
      // Fold multi-item catch-up frames into a single state update per bounded
      // slice so startup and reconnect bursts do not trigger a React render per
      // shell event, while live single events still apply immediately.
      Stream.chunks,
      Stream.runForEach(applyNaturalChunk),
    ),
  );
  yield* SubscriptionRef.changes(supervisor.state).pipe(
    Stream.runForEach(() =>
      SubscriptionRef.get(supervisor.state).pipe(
        Effect.flatMap((connectionState) => {
          switch (connectionProjectionPhase(connectionState)) {
            case "synchronizing":
              return setConnectionSynchronizing(connectionState);
            case "disconnected":
              return setDisconnected;
            case "ready":
              return setReady(connectionState);
          }
        }),
      ),
    ),
    Effect.forkScoped,
  );

  return state;
});

export function shellStateChanges(
  environmentId: EnvironmentId,
  expectedSequence: Stream.Stream<number> = Stream.never,
) {
  return followStreamInEnvironment(
    environmentId,
    Stream.unwrap(
      makeEnvironmentShellState(expectedSequence).pipe(Effect.map(SubscriptionRef.changes)),
    ),
  );
}

export interface EnvironmentShellSummary {
  readonly hasSnapshot: boolean;
  readonly hasSynchronizingShell: boolean;
  readonly hasCachedShell: boolean;
  readonly hasLiveShell: boolean;
  readonly firstError: string | null;
  readonly latestSnapshotUpdatedAt: string | null;
}

const EMPTY_ENVIRONMENT_SHELL_SUMMARY: EnvironmentShellSummary = Object.freeze({
  hasSnapshot: false,
  hasSynchronizingShell: false,
  hasCachedShell: false,
  hasLiveShell: false,
  firstError: null,
  latestSnapshotUpdatedAt: null,
});

const EMPTY_SERVER_CONFIGS: ReadonlyMap<EnvironmentId, ServerConfig> = new Map();

function shellSummariesEqual(
  left: EnvironmentShellSummary,
  right: EnvironmentShellSummary,
): boolean {
  return (
    left.hasSnapshot === right.hasSnapshot &&
    left.hasSynchronizingShell === right.hasSynchronizingShell &&
    left.hasCachedShell === right.hasCachedShell &&
    left.hasLiveShell === right.hasLiveShell &&
    left.firstError === right.firstError &&
    left.latestSnapshotUpdatedAt === right.latestSnapshotUpdatedAt
  );
}

function mapsEqual<K, V>(left: ReadonlyMap<K, V>, right: ReadonlyMap<K, V>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const [key, value] of left) {
    if (right.get(key) !== value) {
      return false;
    }
  }
  return true;
}

export function createEnvironmentShellSummaryAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly shellStateValueAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
}) {
  let previousSummary = EMPTY_ENVIRONMENT_SHELL_SUMMARY;
  return Atom.make((get) => {
    let hasSnapshot = false;
    let hasSynchronizingShell = false;
    let hasCachedShell = false;
    let hasLiveShell = false;
    let firstError: string | null = null;
    let latestSnapshotUpdatedAt: string | null = null;

    for (const environmentId of get(input.catalogValueAtom).entries.keys()) {
      const state = get(input.shellStateValueAtom(environmentId));
      hasSynchronizingShell ||= state.status === "synchronizing";
      hasCachedShell ||= state.status === "cached";
      hasLiveShell ||= state.status === "live";
      if (firstError === null) {
        firstError = Option.getOrNull(state.error);
      }
      if (Option.isNone(state.snapshot)) {
        continue;
      }
      hasSnapshot = true;
      const updatedAt = state.snapshot.value.updatedAt;
      if (latestSnapshotUpdatedAt === null || updatedAt > latestSnapshotUpdatedAt) {
        latestSnapshotUpdatedAt = updatedAt;
      }
    }

    const next: EnvironmentShellSummary = {
      hasSnapshot,
      hasSynchronizingShell,
      hasCachedShell,
      hasLiveShell,
      firstError,
      latestSnapshotUpdatedAt,
    };
    if (shellSummariesEqual(previousSummary, next)) {
      return previousSummary;
    }
    previousSummary = next;
    return previousSummary;
  }).pipe(Atom.withLabel("environment-shell-summary"));
}

/** Failed attempts startup waits through; one more and it goes on without that chat list. */
const FIRST_CONNECTION_ATTEMPTS = 2;

function ranOutOfFirstRetries(connection: SupervisorConnectionState): boolean {
  return (
    connection.phase === "blocked" ||
    (connection.phase === "backoff" && connection.attempt > FIRST_CONNECTION_ATTEMPTS)
  );
}

function isStillStarting(connection: SupervisorConnectionState): boolean {
  return (
    connectionProjectionPhase(connection) !== "disconnected" ||
    (connection.phase === "backoff" &&
      connection.desired &&
      connection.attempt <= FIRST_CONNECTION_ATTEMPTS)
  );
}

/**
 * True once every registered environment has its chat list or has proved
 * unreachable. An environment that ran out of its first retries, or was refused,
 * is not waited for again until it connects, so its later retries leave this
 * alone. Once it connects it is judged like any other: a drop before its list
 * loads ends the wait at once on a late attempt, but not on one of the first.
 * Removing it and adding it again also starts over.
 */
export function createAllEnvironmentShellsBootstrappedAtom(input: {
  readonly catalogAtom: Atom.Atom<AsyncResult.AsyncResult<EnvironmentCatalogState, unknown>>;
  readonly connectionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, unknown>>;
  readonly shellStateValueAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
}) {
  // Kept here because the connection state cannot tell: its attempt count
  // starts over after the device was offline or a connection held for a while.
  let gaveUp: ReadonlySet<EnvironmentId> = new Set();
  return Atom.make((get) => {
    const catalog = AsyncResult.value(get(input.catalogAtom));
    if (Option.isNone(catalog)) {
      return false;
    }
    const nextGaveUp = new Set<EnvironmentId>();
    let ready = true;
    // Visits every environment even once one is not ready, so that another
    // giving up meanwhile is not missed.
    for (const environmentId of catalog.value.entries.keys()) {
      if (Option.isSome(get(input.shellStateValueAtom(environmentId)).snapshot)) {
        continue;
      }
      const connection = Option.getOrElse(
        AsyncResult.value(get(input.connectionStateAtom(environmentId))),
        () => AVAILABLE_CONNECTION_STATE,
      );
      if (
        ranOutOfFirstRetries(connection) ||
        (gaveUp.has(environmentId) && connection.phase !== "connected")
      ) {
        nextGaveUp.add(environmentId);
      } else if (isStillStarting(connection)) {
        ready = false;
      }
    }
    gaveUp = nextGaveUp;
    return ready;
  }).pipe(Atom.withLabel("all-environment-shells-bootstrapped"));
}

export function createEnvironmentServerConfigsAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  let previousServerConfigs = EMPTY_SERVER_CONFIGS;
  return Atom.make((get) => {
    const next = new Map<EnvironmentId, ServerConfig>();
    for (const environmentId of get(input.catalogValueAtom).entries.keys()) {
      const config = get(input.serverConfigValueAtom(environmentId));
      if (config !== null) {
        next.set(environmentId, config);
      }
    }
    if (mapsEqual(previousServerConfigs, next)) {
      return previousServerConfigs;
    }
    previousServerConfigs = next;
    return previousServerConfigs;
  }).pipe(Atom.withLabel("environment-server-configs"));
}

export function createEnvironmentShellAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    | EnvironmentRegistry
    | EnvironmentCacheStore
    | ShellSnapshotLoader
    | DeferredThreadCommandStore
    | R,
    E
  >,
) {
  const expectedSequenceAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<number | null>(null),
  );
  const rawStateAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(
      (get) =>
        shellStateChanges(
          environmentId,
          get
            .stream(expectedSequenceAtom(environmentId))
            .pipe(Stream.filter((sequence): sequence is number => sequence !== null)),
        ),
      { initialValue: EMPTY_SHELL_STATE },
    ),
  );

  const deferredAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(deferredThreadCommandChanges(environmentId), { initialValue: [] }),
  );
  const stateAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const pending = Option.getOrElse(
        AsyncResult.value(get(deferredAtom(environmentId))),
        () => [],
      );
      return AsyncResult.map(get(rawStateAtom(environmentId)), (state) => ({
        ...state,
        snapshot: Option.map(state.snapshot, (snapshot) => {
          rememberThreadShells(environmentId, snapshot.threads);
          return projectDeferredThreadSnapshot(snapshot, pending, false);
        }),
      }));
    }),
  );

  const stateValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      Option.getOrElse(AsyncResult.value(get(stateAtom(environmentId))), () => EMPTY_SHELL_STATE),
    ).pipe(Atom.withLabel(`environment-shell-state-value:${environmentId}`)),
  );

  return {
    stateAtom,
    stateValueAtom,
    deferredAtom,
    expectSequence: (
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
      sequence: number,
    ) => registry.set(expectedSequenceAtom(environmentId), sequence),
  };
}

export * from "./models.ts";
export * from "./shellCommands.ts";
export * from "./shellReducer.ts";
export * from "./shellSnapshotHttp.ts";
export * from "./snapshots.ts";
