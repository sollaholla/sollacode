import {
  TerminalSessionLookupError,
  type TerminalAttachInput,
  type TerminalAttachStreamEvent,
  type TerminalError,
  type TerminalEvent,
  type TerminalGetLayoutInput,
  type TerminalGetLayoutResult,
  type TerminalLayoutStreamEvent,
  type TerminalListInput,
  type TerminalMetadataStreamEvent,
  type TerminalOpenInput,
  type TerminalSessionSnapshot,
  type TerminalSetLayoutInput,
  type TerminalSummary,
  type TerminalThreadLayout,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { reconcileTerminalThreadLayoutGroups, terminalIdsInThreadLayout } from "../threadLayout.ts";
import type { TerminalPersistence } from "./historyPersistence.ts";
import {
  isDuplicateAttachSnapshotEvent,
  shouldPublishTerminalMetadataEvent,
  snapshot,
  summary,
  terminalEventToAttachEvent,
  toSessionKey,
  type TerminalManagerState,
  type TerminalSessionState,
} from "./sessionState.ts";

export interface TerminalStreamSubscriptionsDeps {
  readonly readManagerState: Effect.Effect<TerminalManagerState>;
  readonly getSession: (
    threadId: string,
    terminalId: string,
  ) => Effect.Effect<Option.Option<TerminalSessionState>>;
  readonly withThreadLock: <A, E, R>(
    threadId: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly openLocked: (
    input: TerminalOpenInput,
  ) => Effect.Effect<TerminalSessionSnapshot, TerminalError>;
  readonly awaitPersistedSessionsRestored: Effect.Effect<void>;
  readonly persistence: TerminalPersistence;
  readonly closedSessionTombstones: Set<string>;
  readonly threadLayouts: Map<string, TerminalThreadLayout>;
  readonly terminalEventListeners: Set<(event: TerminalEvent) => Effect.Effect<void>>;
  readonly terminalMetadataListeners: Set<
    (event: TerminalMetadataStreamEvent) => Effect.Effect<void>
  >;
  readonly terminalLayoutListeners: Set<(event: TerminalLayoutStreamEvent) => Effect.Effect<void>>;
}

export function makeTerminalStreamSubscriptions(deps: TerminalStreamSubscriptionsDeps) {
  const {
    readManagerState,
    getSession,
    withThreadLock,
    openLocked,
    awaitPersistedSessionsRestored,
    persistence,
    closedSessionTombstones,
    threadLayouts,
    terminalEventListeners,
    terminalMetadataListeners,
    terminalLayoutListeners,
  } = deps;

  const openOrAttachForStreamLocked = Effect.fn("terminal.openOrAttachForStreamLocked")(function* (
    input: TerminalAttachInput,
  ) {
    const terminalId = input.terminalId;
    const existing = yield* getSession(input.threadId, terminalId);

    if (Option.isNone(existing)) {
      // Attaching is viewing, not creating: a pane that outlived an
      // explicit close on another machine must not resurrect the session.
      if (!input.cwd || closedSessionTombstones.has(toSessionKey(input.threadId, terminalId))) {
        return yield* new TerminalSessionLookupError({
          threadId: input.threadId,
          terminalId,
        });
      }

      return yield* openLocked({
        ...input,
        terminalId,
        cwd: input.cwd,
      });
    }

    const session = existing.value;

    if (!session.process && input.cwd && input.restartIfNotRunning === true) {
      return yield* openLocked({
        ...input,
        terminalId,
        cwd: input.cwd,
      });
    }

    // Attach streams output to another viewer. Do not let that viewer's
    // grid (a phone, a narrow pane) resize the shared PTY — desktop
    // geometry stays authoritative until something calls resize().
    return yield* snapshot(session);
  });

  const openOrAttachForStream = (input: TerminalAttachInput) =>
    withThreadLock(input.threadId, openOrAttachForStreamLocked(input));

  const readAllTerminalMetadata = () =>
    readManagerState.pipe(
      Effect.map((state) =>
        [...state.sessions.values()]
          .map(summary)
          .sort(
            (left, right) =>
              right.updatedAt.localeCompare(left.updatedAt) ||
              left.threadId.localeCompare(right.threadId) ||
              left.terminalId.localeCompare(right.terminalId),
          ),
      ),
    );

  const readTerminalMetadata = (input: {
    readonly threadId: string;
    readonly terminalId: string;
  }) =>
    getSession(input.threadId, input.terminalId).pipe(
      Effect.map((session) => (Option.isSome(session) ? summary(session.value) : null)),
    );

  const subscribe = (
    listener: (event: TerminalEvent) => Effect.Effect<void>,
  ): Effect.Effect<() => void> =>
    Effect.sync(() => {
      terminalEventListeners.add(listener);
      return () => {
        terminalEventListeners.delete(listener);
      };
    });

  const attachStream = (
    input: TerminalAttachInput,
    listener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
  ): Effect.Effect<() => void, TerminalError> => {
    let unsubscribe: (() => void) | null = null;

    return Effect.gen(function* () {
      const bufferedEvents: TerminalEvent[] = [];
      let deliverLive = false;

      unsubscribe = yield* subscribe((event) => {
        if (event.threadId !== input.threadId || event.terminalId !== input.terminalId) {
          return Effect.void;
        }

        if (!deliverLive) {
          bufferedEvents.push(event);
          return Effect.void;
        }

        const attachEvent = terminalEventToAttachEvent(event);
        return attachEvent ? listener(attachEvent) : Effect.void;
      });

      const initialSnapshot = yield* openOrAttachForStream(input);

      yield* listener({
        type: "snapshot",
        snapshot: initialSnapshot,
      });

      for (const event of bufferedEvents) {
        if (isDuplicateAttachSnapshotEvent(event, initialSnapshot)) {
          continue;
        }

        const attachEvent = terminalEventToAttachEvent(event);
        if (attachEvent) {
          yield* listener(attachEvent);
        }
      }

      deliverLive = true;
      return () => {
        unsubscribe?.();
        unsubscribe = null;
      };
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.flatMap(
          Effect.sync(() => {
            unsubscribe?.();
            unsubscribe = null;
          }),
          () => Effect.failCause(cause),
        ),
      ),
    );
  };

  const metadataEventFromTerminalEvent = (
    event: TerminalEvent,
  ): Effect.Effect<TerminalMetadataStreamEvent | null> => {
    if (!shouldPublishTerminalMetadataEvent(event)) {
      return Effect.succeed(null);
    }

    if (event.type === "closed") {
      return Effect.succeed({
        type: "remove" as const,
        threadId: event.threadId,
        terminalId: event.terminalId,
      });
    }

    return readTerminalMetadata({
      threadId: event.threadId,
      terminalId: event.terminalId,
    }).pipe(
      Effect.map((terminal) =>
        terminal
          ? {
              type: "upsert" as const,
              terminal,
            }
          : null,
      ),
    );
  };

  const offerMetadataEvent = (
    listener: (event: TerminalMetadataStreamEvent) => Effect.Effect<void>,
    event: TerminalEvent,
  ) =>
    metadataEventFromTerminalEvent(event).pipe(
      Effect.flatMap((metadataEvent) => (metadataEvent ? listener(metadataEvent) : Effect.void)),
    );

  const subscribeMetadata = (
    listener: (event: TerminalMetadataStreamEvent) => Effect.Effect<void>,
  ): Effect.Effect<() => void> => {
    let unsubscribe: (() => void) | null = null;

    return Effect.gen(function* () {
      const bufferedEvents: TerminalEvent[] = [];
      let deliverLive = false;

      const unsubscribeEvents = yield* subscribe((event) => {
        if (!deliverLive) {
          bufferedEvents.push(event);
          return Effect.void;
        }

        return offerMetadataEvent(listener, event);
      });
      // Direct-notify channel for changes without a wire event (resize).
      const directListener = (event: TerminalMetadataStreamEvent) =>
        deliverLive ? listener(event) : Effect.void;
      terminalMetadataListeners.add(directListener);
      unsubscribe = () => {
        unsubscribeEvents();
        terminalMetadataListeners.delete(directListener);
      };

      yield* awaitPersistedSessionsRestored;
      const terminals = yield* readAllTerminalMetadata();
      yield* listener({
        type: "snapshot",
        terminals,
      });

      for (const event of bufferedEvents) {
        yield* offerMetadataEvent(listener, event);
      }

      deliverLive = true;
      return () => {
        unsubscribe?.();
        unsubscribe = null;
      };
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.flatMap(
          Effect.sync(() => {
            unsubscribe?.();
            unsubscribe = null;
          }),
          () => Effect.failCause(cause),
        ),
      ),
    );
  };

  const getLayout = Effect.fn("terminal.getLayout")(
    (input: TerminalGetLayoutInput): Effect.Effect<TerminalGetLayoutResult, TerminalError> =>
      Effect.succeed({ layout: threadLayouts.get(input.threadId) ?? null }),
  );

  const setLayoutLocked = Effect.fn("terminal.setLayoutLocked")(function* (
    input: TerminalSetLayoutInput,
  ) {
    // A delayed focused client must not put an explicitly closed pane
    // back into the durable document. Explicit open clears the tombstone.
    const terminalIds = terminalIdsInThreadLayout(input.groups).filter(
      (terminalId) => !closedSessionTombstones.has(toSessionKey(input.threadId, terminalId)),
    );
    const groups = reconcileTerminalThreadLayoutGroups(input.groups, terminalIds);
    return yield* persistence.persistThreadLayoutGroups(input.threadId, groups, true, true);
  });

  const setLayout = (
    input: TerminalSetLayoutInput,
  ): Effect.Effect<TerminalThreadLayout, TerminalError> =>
    // The boot repair owns persisted documents until all restartable
    // sessions have been restored. Wait before taking the per-thread lock,
    // since restore itself needs that lock to recreate each session.
    awaitPersistedSessionsRestored.pipe(
      Effect.andThen(withThreadLock(input.threadId, setLayoutLocked(input))),
    );

  const subscribeLayouts = (
    listener: (event: TerminalLayoutStreamEvent) => Effect.Effect<void>,
  ): Effect.Effect<() => void> => {
    let unsubscribe: (() => void) | null = null;

    return Effect.gen(function* () {
      const buffered: TerminalLayoutStreamEvent[] = [];
      let deliverLive = false;
      const bufferingListener = (event: TerminalLayoutStreamEvent) => {
        if (!deliverLive) {
          buffered.push(event);
          return Effect.void;
        }
        return listener(event);
      };
      terminalLayoutListeners.add(bufferingListener);
      unsubscribe = () => {
        terminalLayoutListeners.delete(bufferingListener);
      };

      yield* listener({
        type: "snapshot",
        layouts: [...threadLayouts.values()],
      });
      for (const event of buffered) {
        yield* listener(event);
      }
      deliverLive = true;
      return () => {
        unsubscribe?.();
        unsubscribe = null;
      };
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.flatMap(
          Effect.sync(() => {
            unsubscribe?.();
            unsubscribe = null;
          }),
          () => Effect.failCause(cause),
        ),
      ),
    );
  };

  const list = Effect.fn("terminal.list")(function* (
    input: TerminalListInput,
  ): Effect.fn.Return<ReadonlyArray<TerminalSummary>, TerminalError> {
    yield* awaitPersistedSessionsRestored;
    const terminals = yield* readAllTerminalMetadata();
    if (input.threadId === undefined) {
      return terminals;
    }
    return terminals.filter((terminal) => terminal.threadId === input.threadId);
  });

  return {
    subscribe,
    attachStream,
    subscribeMetadata,
    getLayout,
    setLayout,
    subscribeLayouts,
    list,
  };
}
