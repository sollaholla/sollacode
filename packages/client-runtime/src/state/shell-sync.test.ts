import {
  EnvironmentId,
  ORCHESTRATION_WS_METHODS,
  ProjectId,
  type OrchestrationShellSnapshot,
  type OrchestrationShellStreamItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as Persistence from "../platform/persistence.ts";
import * as RpcSession from "../rpc/session.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import { makeEnvironmentShellState, ShellSnapshotLoader } from "./shell.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: TARGET.wsBaseUrl,
  httpAuthorization: null,
  target: TARGET,
};

const LIVE_SHELL_SNAPSHOT: OrchestrationShellSnapshot = {
  snapshotSequence: 1,
  projects: [],
  threads: [],
  updatedAt: "2026-06-06T00:00:00.000Z",
};

function session(client: WsRpcProtocolClient): RpcSession.RpcSession {
  return {
    client,
    initialConfig: Effect.succeed({ shellResumeCompletionMarker: true } as never),
    ready: Effect.void,
    probe: Effect.void,
    closed: Effect.never,
  };
}

describe("environment shell synchronization", () => {
  it.effect("publishes live state before persistence and preserves it when ready", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationShellStreamItem>();
      const client = {
        [ORCHESTRATION_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
      const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
        Option.some(session(client)),
      );
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: supervisorState,
        session: activeSession,
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeed(Option.none()),
        saveShell: () => Effect.never,
        loadThread: () => Effect.succeed(Option.none()),
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeed(Option.none()),
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeed(Option.none()),
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      // Cold cache with no HTTP snapshot available → falls back to the
      // socket-embedded snapshot.
      const snapshotLoader = ShellSnapshotLoader.of({
        load: () => Effect.succeed(Option.none()),
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader, snapshotLoader),
      );

      yield* SubscriptionRef.set(supervisorState, {
        desired: true,
        network: "online",
        phase: "connecting",
        stage: "synchronizing",
        attempt: 1,
        generation: 1,
        lastFailure: null,
        retryAt: null,
      });
      yield* Queue.offer(events, {
        kind: "snapshot",
        snapshot: LIVE_SHELL_SNAPSHOT,
      });
      const synchronizing = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => state.status === "synchronizing" && Option.isSome(state.snapshot)),
        Stream.runHead,
      );
      expect(Option.getOrThrow(Option.getOrThrow(synchronizing).snapshot)).toEqual(
        LIVE_SHELL_SNAPSHOT,
      );

      yield* Queue.offer(events, { kind: "synchronized" });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => state.status === "live"),
        Stream.runHead,
      );

      // A queued progress state from the generation whose completion marker
      // just arrived is stale; replaying it after mobile browser suspension
      // must not regress the shell to synchronizing.
      yield* SubscriptionRef.set(supervisorState, {
        desired: true,
        network: "online",
        phase: "connecting",
        stage: "opening",
        attempt: 1,
        generation: 1,
        lastFailure: null,
        retryAt: null,
      });
      for (let index = 0; index < 10; index += 1) {
        yield* Effect.yieldNow;
      }
      expect((yield* SubscriptionRef.get(shellState)).status).toBe("live");

      yield* SubscriptionRef.set(supervisorState, {
        desired: true,
        network: "online",
        phase: "connected",
        stage: null,
        attempt: 1,
        generation: 1,
        lastFailure: null,
        retryAt: null,
      });
      for (let index = 0; index < 10; index += 1) {
        yield* Effect.yieldNow;
      }

      const state = yield* SubscriptionRef.get(shellState);
      expect(state.status).toBe("live");
      expect(Option.getOrThrow(state.snapshot)).toEqual(LIVE_SHELL_SNAPSHOT);
    }),
  );

  it.effect("replaces a warm shell cache with an authoritative HTTP snapshot", () =>
    Effect.gen(function* () {
      const cachedSnapshot: OrchestrationShellSnapshot = {
        snapshotSequence: 5,
        projects: [],
        threads: [{ id: "stale-thread" } as never],
        updatedAt: "2026-06-06T00:00:00.000Z",
      };
      const httpSnapshot: OrchestrationShellSnapshot = {
        ...cachedSnapshot,
        snapshotSequence: 9,
        threads: [],
        updatedAt: "2026-06-07T00:00:00.000Z",
      };
      const events = yield* Queue.unbounded<OrchestrationShellStreamItem>();
      const capturedAfterSequence = yield* SubscriptionRef.make<number | undefined>(undefined);
      const capturedCompletionMarker = yield* Ref.make<boolean | undefined>(undefined);
      const loaderCalls = yield* SubscriptionRef.make(0);
      const client = {
        [ORCHESTRATION_WS_METHODS.subscribeShell]: (input: {
          readonly afterSequence?: number;
          readonly requestCompletionMarker?: boolean;
        }) =>
          Stream.unwrap(
            Ref.set(capturedCompletionMarker, input.requestCompletionMarker).pipe(
              Effect.andThen(SubscriptionRef.set(capturedAfterSequence, input.afterSequence)),
              Effect.as(Stream.fromQueue(events)),
            ),
          ),
      } as unknown as WsRpcProtocolClient;
      const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
      const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
        Option.some(session(client)),
      );
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: supervisorState,
        session: activeSession,
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeed(Option.some(cachedSnapshot)),
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeed(Option.none()),
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeed(Option.none()),
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeed(Option.none()),
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const snapshotLoader = ShellSnapshotLoader.of({
        load: () =>
          SubscriptionRef.update(loaderCalls, (count) => count + 1).pipe(
            Effect.as(Option.some(httpSnapshot)),
          ),
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader, snapshotLoader),
      );

      // Wait until the subscription is established from the warm cache.
      yield* SubscriptionRef.changes(capturedAfterSequence).pipe(
        Stream.filter((value) => value !== undefined),
        Stream.runHead,
      );

      expect(yield* SubscriptionRef.get(capturedAfterSequence)).toBe(9);
      expect(yield* Ref.get(capturedCompletionMarker)).toBe(true);
      expect(yield* SubscriptionRef.get(loaderCalls)).toBe(1);
      const synchronizing = yield* SubscriptionRef.get(shellState);
      expect(synchronizing.status).toBe("synchronizing");
      expect(Option.getOrThrow(synchronizing.snapshot)).toEqual(httpSnapshot);

      yield* Queue.offer(events, { kind: "synchronized" });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((value) => value.status === "live"),
        Stream.runHead,
      );
    }),
  );

  it.effect.each([
    "live tail overflows",
    "completed subscription ends",
    "completion marker goes missing",
    "completed subscription falls behind a fork",
  ] as const)("reloads the chat list when the %s", (cause) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationShellStreamItem>();
      const forkReceipts = yield* Queue.unbounded<number>();
      const subscriptions = yield* Queue.unbounded<{
        readonly afterSequence?: number;
        readonly requestCompletionMarker?: boolean;
      }>();
      const loaderCalls = yield* Ref.make(0);
      const client = {
        [ORCHESTRATION_WS_METHODS.subscribeShell]: (input: {
          readonly afterSequence?: number;
          readonly requestCompletionMarker?: boolean;
        }) => {
          const stream = Stream.fromQueue(events);
          const firstSubscriptionEnds =
            cause === "completed subscription ends" && input.afterSequence === 10;
          return Stream.unwrap(
            Queue.offer(subscriptions, input).pipe(
              Effect.as(firstSubscriptionEnds ? stream.pipe(Stream.take(1)) : stream),
            ),
          );
        },
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeed(Option.some(LIVE_SHELL_SNAPSHOT)),
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeed(Option.none()),
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeed(Option.none()),
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeed(Option.none()),
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const snapshotLoader = ShellSnapshotLoader.of({
        load: () =>
          Ref.updateAndGet(loaderCalls, (count) => count + 1).pipe(
            Effect.map((count) =>
              Option.some({ ...LIVE_SHELL_SNAPSHOT, snapshotSequence: count * 10 }),
            ),
          ),
      });
      const shellState = yield* makeEnvironmentShellState(Stream.fromQueue(forkReceipts)).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader, snapshotLoader),
      );

      expect((yield* Queue.take(subscriptions)).afterSequence).toBe(10);
      if (cause !== "completion marker goes missing") {
        yield* Queue.offer(events, { kind: "synchronized" });
        if (cause !== "completed subscription ends") {
          yield* SubscriptionRef.changes(shellState).pipe(
            Stream.filter((state) => state.status === "live"),
            Stream.runHead,
          );
        }
      }
      switch (cause) {
        case "live tail overflows":
          yield* Queue.offer(events, { kind: "resync-required" });
          break;
        case "completed subscription ends":
          yield* TestClock.adjust("1 second");
          break;
        case "completion marker goes missing":
          yield* TestClock.adjust("15 seconds");
          break;
        case "completed subscription falls behind a fork":
          yield* Queue.offer(forkReceipts, 10);
          yield* TestClock.adjust("3 seconds");
          expect(yield* Ref.get(loaderCalls)).toBe(1);
          yield* Queue.offer(forkReceipts, 11);
          yield* TestClock.adjust("3 seconds");
          break;
      }
      expect((yield* Queue.take(subscriptions)).afterSequence).toBe(20);
      expect(yield* Ref.get(loaderCalls)).toBe(2);
      expect(
        Option.getOrThrow((yield* SubscriptionRef.get(shellState)).snapshot).snapshotSequence,
      ).toBe(20);
    }),
  );

  it.effect("keeps the live shell subscription stable when the app becomes active", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationShellStreamItem>();
      const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
      const loaderCalls = yield* Ref.make(0);
      const subscriptionCount = yield* Ref.make(0);
      const client = {
        [ORCHESTRATION_WS_METHODS.subscribeShell]: () =>
          Stream.unwrap(
            Ref.update(subscriptionCount, (count) => count + 1).pipe(
              Effect.as(Stream.fromQueue(events)),
            ),
          ),
      } as unknown as WsRpcProtocolClient;
      const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: supervisorState,
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeed(Option.some(LIVE_SHELL_SNAPSHOT)),
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeed(Option.none()),
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeed(Option.none()),
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeed(Option.none()),
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const snapshotLoader = ShellSnapshotLoader.of({
        load: () =>
          Ref.updateAndGet(loaderCalls, (count) => count + 1).pipe(
            Effect.map((count) =>
              Option.some({ ...LIVE_SHELL_SNAPSHOT, snapshotSequence: count * 10 }),
            ),
          ),
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader, snapshotLoader),
        Effect.provideService(
          ConnectionWakeups.ConnectionWakeups,
          ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.fromQueue(wakeups) }),
        ),
      );

      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter(
          (value) =>
            value.status === "synchronizing" &&
            Option.isSome(value.snapshot) &&
            value.snapshot.value.snapshotSequence === 10,
        ),
        Stream.runHead,
      );
      yield* Queue.offer(events, { kind: "synchronized" });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((value) => value.status === "live"),
        Stream.runHead,
      );

      yield* Queue.offer(wakeups, "application-active");
      for (let attempt = 0; attempt < 100; attempt += 1) {
        yield* Effect.yieldNow;
      }

      const latest = yield* SubscriptionRef.get(shellState);
      expect(latest.status).toBe("live");
      expect(Option.getOrThrow(latest.snapshot).snapshotSequence).toBe(10);
      expect(yield* Ref.get(loaderCalls)).toBe(1);
      expect(yield* Ref.get(subscriptionCount)).toBe(1);
    }),
  );

  it.effect("folds consecutive catch-up shell events in one chunk into a single state update", () =>
    Effect.gen(function* () {
      const catchUpItems: ReadonlyArray<OrchestrationShellStreamItem> = [
        { kind: "snapshot", snapshot: LIVE_SHELL_SNAPSHOT },
        {
          kind: "project-upserted",
          sequence: 2,
          project: {
            id: ProjectId.make("project-1"),
            title: "Acme One",
            workspaceRoot: "/workspace/acme-one",
            repositoryIdentity: null,
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-06-06T00:00:01.000Z",
            updatedAt: "2026-06-06T00:00:01.000Z",
          },
        },
        {
          kind: "project-upserted",
          sequence: 3,
          project: {
            id: ProjectId.make("project-2"),
            title: "Acme Two",
            workspaceRoot: "/workspace/acme-two",
            repositoryIdentity: null,
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-06-06T00:00:02.000Z",
            updatedAt: "2026-06-06T00:00:02.000Z",
          },
        },
        {
          kind: "project-upserted",
          sequence: 4,
          project: {
            id: ProjectId.make("project-3"),
            title: "Acme Three",
            workspaceRoot: "/workspace/acme-three",
            repositoryIdentity: null,
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-06-06T00:00:03.000Z",
            updatedAt: "2026-06-06T00:00:03.000Z",
          },
        },
        { kind: "synchronized" },
      ];
      const client = {
        [ORCHESTRATION_WS_METHODS.subscribeShell]: () => Stream.fromIterable(catchUpItems),
      } as unknown as WsRpcProtocolClient;
      const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: supervisorState,
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeed(Option.none()),
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeed(Option.none()),
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeed(Option.none()),
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeed(Option.none()),
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const snapshotLoader = ShellSnapshotLoader.of({
        load: () => Effect.succeed(Option.none()),
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader, snapshotLoader),
      );

      const observedSequences: Array<number> = [];
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.tap((value) =>
          Effect.sync(() => {
            if (Option.isSome(value.snapshot)) {
              observedSequences.push(value.snapshot.value.snapshotSequence);
            }
          }),
        ),
        Stream.filter((value) => value.status === "live"),
        Stream.runHead,
      );

      const latest = yield* SubscriptionRef.get(shellState);
      expect(latest.status).toBe("live");
      const snapshot = Option.getOrThrow(latest.snapshot);
      expect(snapshot.snapshotSequence).toBe(4);
      expect(snapshot.projects.map((project) => project.id)).toEqual([
        ProjectId.make("project-1"),
        ProjectId.make("project-2"),
        ProjectId.make("project-3"),
      ]);
      // Sequence 2 and 3 were folded with sequence 4 into a single state update.
      expect(observedSequences).not.toContain(2);
      expect(observedSequences).not.toContain(3);
      expect(observedSequences).toContain(4);
    }),
  );

  it.effect("gives a slow link longer each time instead of cancelling every attempt", () =>
    Effect.gen(function* () {
      // 20 seconds to answer: longer than the first attempt may take. Equal
      // attempts were each cancelled at the same point, so the list never loaded.
      const answerAfter = "20 seconds";
      const httpTimeouts: number[] = [];
      let subscriptions = 0;
      const client = {
        [ORCHESTRATION_WS_METHODS.subscribeShell]: () => {
          subscriptions += 1;
          return Stream.fromEffect(Effect.sleep(answerAfter)).pipe(
            Stream.flatMap(() =>
              Stream.make(
                { kind: "snapshot" as const, snapshot: LIVE_SHELL_SNAPSHOT },
                { kind: "synchronized" as const },
              ),
            ),
            Stream.concat(Stream.never),
          );
        },
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          desired: true,
          network: "online",
          phase: "connected",
          stage: null,
          attempt: 1,
          generation: 1,
          lastFailure: null,
          retryAt: null,
        }),
        session: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
          Option.some(session(client)),
        ),
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeed(Option.none()),
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeed(Option.none()),
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeed(Option.none()),
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeed(Option.none()),
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(
          ShellSnapshotLoader,
          ShellSnapshotLoader.of({
            load: (_prepared, timeoutMs) =>
              Effect.sync(() => {
                httpTimeouts.push(timeoutMs ?? 0);
                return Option.none();
              }),
          }),
        ),
      );
      for (let second = 0; second < 60; second += 1) yield* TestClock.adjust("1 second");
      expect((yield* SubscriptionRef.get(shellState)).status).toBe("live");
      expect(subscriptions).toBe(2);
      expect(httpTimeouts).toHaveLength(2);
      expect(httpTimeouts[1]).toBe(httpTimeouts[0]! * 2);
    }),
  );
});
