import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import {
  type OrchestrationEvent,
  type OrchestrationShellStreamEvent,
  type OrchestrationShellStreamItem,
  OrchestrationGetSnapshotError,
  type ORCHESTRATION_WS_METHODS,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import type * as OrchestrationEngine from "../orchestration/Services/OrchestrationEngine.ts";
import type * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import type * as ThreadSubscriptionRegistry from "../orchestration/Services/ThreadSubscriptionRegistry.ts";
import type * as ThreadPendingWorkSignal from "../persistence/Services/ThreadPendingWorkSignal.ts";
import * as ProjectionLiveBuffer from "../stream/ProjectionLiveBuffer.ts";
import { SHELL_RESUME_MAX_GAP } from "./helpers.ts";
import type { OrchestrationWsHandlers } from "./shared.ts";

// A busy streaming turn emits one item per assistant delta plus one per
// tool activity, and the buffer must also absorb everything published
// while a multi-MB snapshot is loading or crossing a slow link. At 256
// a single live turn overflowed the buffer, forcing a resync — whose
// snapshot load overflowed again, looping "Catching up" forever on
// remote clients and dropping live deltas until a remount.
export const PROJECTION_LIVE_BUFFER_CAPACITY = 4096;

const SHELL_REFETCH_CONCURRENCY = 8;

// Small time/size window over which to coalesce shell events. The window
// bounds the worst-case added latency for a brand-new thread to appear in
// the sidebar (imperceptible), while collapsing high-frequency streaming
// traffic so it can't serialize the shell stream behind per-event DB reads.
const SHELL_COALESCE_WINDOW = Duration.millis(50);
const SHELL_COALESCE_MAX_CHUNK = 512;

type ShellLiveInput =
  | { readonly kind: "event"; readonly event: OrchestrationEvent }
  | { readonly kind: "pending-work"; readonly threadId: ThreadId }
  | { readonly kind: "synchronized" }
  | { readonly kind: "resync-required" };

type SubscribeShellInput = Parameters<
  OrchestrationWsHandlers[typeof ORCHESTRATION_WS_METHODS.subscribeShell]
>[0];

export interface OrchestrationShellStreamDeps {
  readonly projectionSnapshotQuery: ProjectionSnapshotQuery.ProjectionSnapshotQuery["Service"];
  readonly threadSubscriptionRegistry: ThreadSubscriptionRegistry.ThreadSubscriptionRegistry["Service"];
  readonly orchestrationEngine: OrchestrationEngine.OrchestrationEngineService["Service"];
  readonly threadPendingWorkSignal: ThreadPendingWorkSignal.ThreadPendingWorkSignal["Service"];
}

/**
 * Builds the `orchestration.subscribeShell` stream handler, coalescing bursts
 * of domain events and pending-work transitions into bounded shell refetches.
 */
export function makeOrchestrationShellSubscription(deps: OrchestrationShellStreamDeps) {
  const {
    projectionSnapshotQuery,
    threadSubscriptionRegistry,
    orchestrationEngine,
    threadPendingWorkSignal,
  } = deps;

  // Coalescing makes each projection read represent every event for that
  // aggregate in the current window. Retry a typed persistence failure once
  // so a brief read failure cannot strand the shell at its previous state.
  // If both attempts fail, log and drop the stream item; treating an error as
  // a missing row would incorrectly remove a still-active aggregate.
  const retryShellProjectionRead = <A, E>(
    aggregateKind: "project" | "thread",
    aggregateId: string,
    read: Effect.Effect<A, E>,
  ): Effect.Effect<Option.Option<A>, never, never> =>
    read.pipe(
      Effect.retry({ times: 1 }),
      Effect.map(Option.some),
      Effect.tapError((error) =>
        Effect.logWarning("orchestration shell projection refetch failed", {
          aggregateKind,
          aggregateId,
          error,
        }),
      ),
      Effect.orElseSucceed(() => Option.none()),
    );

  const projectUpsertOrRemove = (
    projectId: ProjectId,
    sequence: number,
  ): Effect.Effect<Option.Option<OrchestrationShellStreamEvent>, never, never> =>
    retryShellProjectionRead(
      "project",
      projectId,
      projectionSnapshotQuery.getProjectShellById(projectId),
    ).pipe(
      Effect.map(
        Option.flatMap((project) =>
          Option.match(project, {
            onNone: () =>
              Option.some<OrchestrationShellStreamEvent>({
                kind: "project-removed" as const,
                sequence,
                projectId,
              }),
            onSome: (nextProject) =>
              Option.some<OrchestrationShellStreamEvent>({
                kind: "project-upserted" as const,
                sequence,
                project: nextProject,
              }),
          }),
        ),
      ),
    );

  // Refetch a thread's shell and emit an upsert if it is still active, or a
  // `thread-removed` if the projection has no active row for it. Emitting a
  // removal on a `none` (rather than dropping the event) is what keeps
  // coalescing correct: when a burst collapses a `thread.deleted`/`archived`
  // into a later refetchable event for the same thread, the refetch returns
  // `none` for the now-inactive row and this still tells the sidebar to drop
  // it. A `thread-removed` the client does not have is a harmless no-op. The
  // projection commits in the same transaction before the event publishes,
  // so a `none` reliably means the thread is deleted or archived, not
  // not-yet-persisted.
  const threadUpsertOrRemove = (
    threadId: ThreadId,
    sequence: number,
  ): Effect.Effect<Option.Option<OrchestrationShellStreamEvent>, never, never> =>
    retryShellProjectionRead(
      "thread",
      threadId,
      projectionSnapshotQuery.getThreadShellById(threadId),
    ).pipe(
      Effect.map(
        Option.flatMap((thread) =>
          Option.match(thread, {
            onNone: () =>
              Option.some<OrchestrationShellStreamEvent>({
                kind: "thread-removed" as const,
                sequence,
                threadId,
              }),
            onSome: (nextThread) =>
              Option.some<OrchestrationShellStreamEvent>({
                kind: "thread-upserted" as const,
                sequence,
                thread: nextThread,
              }),
          }),
        ),
      ),
    );

  const toShellStreamEvent = (
    event: OrchestrationEvent,
  ): Effect.Effect<Option.Option<OrchestrationShellStreamEvent>, never, never> => {
    switch (event.type) {
      case "project.created":
      case "project.meta-updated":
        return projectUpsertOrRemove(event.payload.projectId, event.sequence);
      case "project.deleted":
        return Effect.succeed(
          Option.some({
            kind: "project-removed" as const,
            sequence: event.sequence,
            projectId: event.payload.projectId,
          }),
        );
      case "thread.deleted":
      case "thread.archived":
        return Effect.succeed(
          Option.some({
            kind: "thread-removed" as const,
            sequence: event.sequence,
            threadId: event.payload.threadId,
          }),
        );
      case "thread.unarchived":
        return threadUpsertOrRemove(event.payload.threadId, event.sequence);
      default:
        if (event.aggregateKind !== "thread") {
          return Effect.succeed(Option.none());
        }
        return threadUpsertOrRemove(ThreadId.make(event.aggregateId), event.sequence);
    }
  };

  // Turn a batch of domain events into shell stream items, coalescing by
  // aggregate first. `toShellStreamEvent` re-reads the *current* projected
  // shell for an aggregate, so within a batch only the latest event per
  // aggregate matters: a burst of streaming `thread.message-sent` deltas for
  // one thread collapses into a single shell refetch, and an unrelated
  // `thread.created` in the same batch is never stuck behind those DB reads.
  //
  // Input events arrive in ascending sequence; we keep the last (highest
  // sequence) event per aggregate, then re-sort ascending before emitting so
  // the client — which applies shell items strictly by increasing sequence
  // and drops any `sequence <= snapshotSequence` — never skips a coalesced
  // item. The refetch runs with bounded concurrency (order-preserving).
  const coalesceShellEvents = (
    events: ReadonlyArray<OrchestrationEvent>,
  ): Effect.Effect<ReadonlyArray<OrchestrationShellStreamEvent>, never, never> =>
    Effect.gen(function* () {
      if (events.length === 0) {
        return [];
      }
      const latestByAggregate = new Map<string, OrchestrationEvent>();
      for (const event of events) {
        latestByAggregate.set(`${event.aggregateKind}:${event.aggregateId}`, event);
      }
      const survivors = Array.from(latestByAggregate.values()).sort(
        (left, right) => left.sequence - right.sequence,
      );
      const shellEvents = yield* Effect.forEach(survivors, toShellStreamEvent, {
        concurrency: SHELL_REFETCH_CONCURRENCY,
      });
      return shellEvents.flatMap((option) => (Option.isSome(option) ? [option.value] : []));
    });

  const coalesceShellStream = <E, R>(
    stream: Stream.Stream<OrchestrationEvent, E, R>,
  ): Stream.Stream<OrchestrationShellStreamEvent, E, R> =>
    stream.pipe(
      Stream.groupedWithin(SHELL_COALESCE_MAX_CHUNK, SHELL_COALESCE_WINDOW),
      Stream.mapEffect(coalesceShellEvents),
      Stream.flatMap((items) => Stream.fromIterable(items)),
    );

  // Read a thread's current pending work for a scheduler transition that
  // produced no event. Reuses the shell read so the value can never
  // disagree with the one a `thread-upserted` would have carried; a thread
  // the projection no longer holds is simply dropped, since `thread-removed`
  // is the event path's job.
  const threadPendingWorkItem = (
    threadId: ThreadId,
  ): Effect.Effect<Option.Option<OrchestrationShellStreamItem>, never, never> =>
    retryShellProjectionRead(
      "thread",
      threadId,
      projectionSnapshotQuery.getThreadShellById(threadId),
    ).pipe(
      Effect.map(
        Option.flatMap(
          Option.map((thread) => ({
            kind: "thread-pending-work" as const,
            threadId,
            pendingWork: thread.pendingWork ?? null,
          })),
        ),
      ),
    );

  // One marker-free stretch of the live stream: the events coalesce as
  // usual, then any pending-work signal the events did not already cover.
  const coalesceShellSegment = (
    events: ReadonlyArray<OrchestrationEvent>,
    pendingWorkThreadIds: ReadonlySet<ThreadId>,
  ): Effect.Effect<ReadonlyArray<OrchestrationShellStreamItem>, never, never> =>
    Effect.gen(function* () {
      const items: Array<OrchestrationShellStreamItem> = [...(yield* coalesceShellEvents(events))];
      // A thread with an event in this window just refetched its entire
      // shell, pendingWork included, so its signal would only repeat that
      // read — and a scheduler transition is usually *caused* by the event
      // next to it, which is where most signals land.
      const refetched = new Set(
        events
          .filter((event) => event.aggregateKind === "thread")
          .map((event) => event.aggregateId),
      );
      const uncovered = Array.from(pendingWorkThreadIds).filter(
        (threadId) => !refetched.has(threadId),
      );
      const pendingWorkItems = yield* Effect.forEach(uncovered, threadPendingWorkItem, {
        concurrency: SHELL_REFETCH_CONCURRENCY,
      });
      for (const item of pendingWorkItems) {
        if (Option.isSome(item)) {
          items.push(item.value);
        }
      }
      return items;
    });

  // A completion marker is queued alongside raw live events so it cannot
  // overtake an event still waiting in the coalescing window. Split each
  // batch at markers and coalesce only the segments on either side.
  const coalesceShellLiveInputs = (
    inputs: ReadonlyArray<ShellLiveInput>,
  ): Effect.Effect<ReadonlyArray<OrchestrationShellStreamItem>, never, never> =>
    Effect.gen(function* () {
      const output: Array<OrchestrationShellStreamItem> = [];
      let pendingEvents: Array<OrchestrationEvent> = [];
      let pendingWorkThreadIds = new Set<ThreadId>();

      for (const input of inputs) {
        if (input.kind === "event") {
          pendingEvents.push(input.event);
          continue;
        }
        if (input.kind === "pending-work") {
          pendingWorkThreadIds.add(input.threadId);
          continue;
        }

        output.push(...(yield* coalesceShellSegment(pendingEvents, pendingWorkThreadIds)));
        pendingEvents = [];
        pendingWorkThreadIds = new Set();
        output.push({ kind: input.kind });
      }

      output.push(...(yield* coalesceShellSegment(pendingEvents, pendingWorkThreadIds)));
      return output;
    });

  const coalesceShellLiveStream = <E, R>(
    stream: Stream.Stream<ShellLiveInput, E, R>,
  ): Stream.Stream<OrchestrationShellStreamItem, E, R> =>
    stream.pipe(
      Stream.groupedWithin(SHELL_COALESCE_MAX_CHUNK, SHELL_COALESCE_WINDOW),
      Stream.mapEffect(coalesceShellLiveInputs),
      Stream.flatMap((items) => Stream.fromIterable(items)),
    );

  return (input: SubscribeShellInput) =>
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        threadSubscriptionRegistry.acquireShell(),
        threadSubscriptionRegistry.release,
      );
      // Coalesce the live shell stream per aggregate over a small window
      // so bursts of high-frequency events (streaming message deltas,
      // activity appends) collapse into a single shell refetch and never
      // serialize a brand-new thread's `thread.created` behind hundreds
      // of per-event DB reads. See coalesceShellStream.
      // Attach live delivery into a scope-bound buffer BEFORE loading any
      // snapshot or draining catch-up, otherwise an event published while
      // the snapshot query is in flight is lost (it is past the snapshot's
      // sequence but the live subscription is not attached yet). Every
      // path below emits from this same buffered live tail. Overlapping
      // events are deduped by sequence on the client.
      const liveBuffer = yield* ProjectionLiveBuffer.make<ShellLiveInput>({
        capacity: PROJECTION_LIVE_BUFFER_CAPACITY,
        resyncItem: { kind: "resync-required" },
      });
      yield* Effect.forkScoped(
        orchestrationEngine.streamDomainEvents.pipe(
          Stream.runForEach((event) => liveBuffer.offer({ kind: "event", event })),
        ),
        { startImmediately: true },
      );
      // Scheduler transitions append nothing to the event log, so a
      // thread whose queued work resolves after its last event would
      // otherwise keep whatever this client read last — the "Auto-
      // resuming" row that never stops counting. Attached to the same
      // buffer, before any snapshot, for the same reason events are.
      // Only for clients that asked: older ones cannot decode the item.
      if (input.requestPendingWorkUpdates === true) {
        yield* Effect.forkScoped(
          threadPendingWorkSignal.changes.pipe(
            Stream.runForEach((threadId) => liveBuffer.offer({ kind: "pending-work", threadId })),
          ),
          { startImmediately: true },
        );
      }
      const bufferedLiveStream = coalesceShellLiveStream(liveBuffer.stream);

      const loadSnapshot = projectionSnapshotQuery.getShellSnapshot().pipe(
        Effect.tapError((cause) =>
          Effect.logError("orchestration shell snapshot load failed", { cause }),
        ),
        Effect.mapError(
          (cause) =>
            new OrchestrationGetSnapshotError({
              message: "Failed to load orchestration shell snapshot",
              cause,
            }),
        ),
      );

      // Offer the completion marker into the same queue as live events.
      // Anything buffered while snapshot/replay work was in flight is
      // therefore delivered before the client is told it is synchronized.
      const synchronizedThenLive =
        input.requestCompletionMarker === true
          ? Stream.concat(
              Stream.fromEffect(
                liveBuffer
                  .offer({ kind: "synchronized" })
                  .pipe(
                    Effect.andThen(liveBuffer.takeAll),
                    Effect.flatMap(coalesceShellLiveInputs),
                  ),
              ).pipe(Stream.flatMap((items) => Stream.fromIterable(items))),
              bufferedLiveStream,
            )
          : bufferedLiveStream;

      // When the client already holds a shell snapshot (cached, or loaded
      // over HTTP) it passes that snapshot's sequence, and we resume by
      // replaying shell events after it instead of re-sending the whole
      // projects/threads list over the socket. If the client is too far
      // behind, we fall back to a fresh snapshot instead of an unbounded
      // replay (see below).
      if (input.afterSequence !== undefined) {
        const afterSequence = input.afterSequence;
        const headSequence = yield* orchestrationEngine.latestSequence;
        const replayGap = headSequence - afterSequence;
        // Gap too large: replaying every intervening event (each a shell
        // refetch) is far more expensive than a single O(active-threads)
        // snapshot. A cursor ahead of this engine's authoritative state
        // is also invalid, so reset it with a snapshot. Send the snapshot
        // followed by the buffered live tail, exactly as the
        // no-afterSequence path does.
        if (replayGap < 0 || replayGap > SHELL_RESUME_MAX_GAP) {
          const snapshot = yield* loadSnapshot;
          return Stream.concat(
            Stream.make({ kind: "snapshot" as const, snapshot }),
            synchronizedThenLive,
          );
        }
        const catchUpStream = coalesceShellStream(
          // Replay only through the head captured above. Newer events
          // are already covered by the live subscription, so this bound
          // cannot chase a moving event-store head or grow the live
          // buffer indefinitely while waiting for an empty page.
          orchestrationEngine.readEvents(afterSequence, replayGap),
        ).pipe(
          Stream.mapError(
            (cause) =>
              new OrchestrationGetSnapshotError({
                message: "Failed to replay orchestration shell events",
                cause,
              }),
          ),
        );
        return Stream.concat(catchUpStream, synchronizedThenLive);
      }

      const snapshot = yield* loadSnapshot;
      return Stream.concat(
        Stream.make({
          kind: "snapshot" as const,
          snapshot,
        }),
        synchronizedThenLive,
      );
    });
}
