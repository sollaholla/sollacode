import {
  PREVIEW_AUTOMATION_V1_OPERATIONS,
  PreviewAutomationClientDisconnectedError,
  PreviewAutomationMalformedResponseError,
  type AuthSessionId,
  type PreviewAutomationHost,
  type PreviewAutomationStreamEvent,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

import {
  classifyResponseError,
  credentialVaultRejection,
  desktopDisconnectedError,
} from "./errorClassification.ts";
import {
  PREVIEW_AUTOMATION_HOST_QUEUE_CAPACITY,
  hostAssignmentKey,
  removeConnectionFromState,
  supportsOperation,
  type BrokerRuntime,
  type BrokerState,
  type ClientConnection,
  type PreviewAutomationBrokerService,
  type PreviewMediaHost,
  type PreviewMediaRoute,
  type RemovedConnection,
} from "./types.ts";

export function makeConnectionManager(runtime: BrokerRuntime) {
  const { crypto, state, routingChanged } = runtime;

  const mediaHostFor = (target: PreviewMediaRoute): PreviewMediaHost | undefined => {
    const current = SynchronizedRef.getUnsafe(state);
    const assigned = current.assignments.get(hostAssignmentKey(target));
    const assignedHost = assigned ? current.clients.get(assigned.clientId) : undefined;
    const liveAssigned =
      assignedHost &&
      assignedHost.connectionId === assigned?.connectionId &&
      assignedHost.queue === assigned?.queue &&
      assignedHost.environmentId === target.environmentId
        ? assignedHost
        : undefined;
    // Match automation routing, including a live older host's ownership. Video
    // support never authorizes moving a tab to a different physical desktop.
    const host =
      liveAssigned ??
      Array.from(current.clients.values())
        .filter(
          (candidate) =>
            candidate.environmentId === target.environmentId &&
            supportsOperation(candidate, "snapshot"),
        )
        .sort(
          (left, right) =>
            Number(right.environmentLocal) - Number(left.environmentLocal) ||
            right.supportedOperations.size - left.supportedOperations.size ||
            Number(right.focused) - Number(left.focused) ||
            right.focusOrder - left.focusOrder,
        )[0];
    return host?.streamsPreviewMedia &&
      host.sessionId !== undefined &&
      supportsOperation(host, "snapshot")
      ? { clientId: host.clientId, connectionId: host.connectionId, sessionId: host.sessionId }
      : undefined;
  };

  const closeConnection = Effect.fn("PreviewAutomationBroker.closeConnection")(function* (
    queue: ClientConnection["queue"],
    removed: Pick<RemovedConnection, "disconnected" | "disconnectedVault">,
  ) {
    yield* Effect.forEach(
      removed.disconnected,
      ({ deferred, context }) =>
        Deferred.fail(deferred, new PreviewAutomationClientDisconnectedError(context)),
      { discard: true },
    );
    yield* Effect.forEach(
      removed.disconnectedVault,
      ({ deferred }) => Deferred.fail(deferred, desktopDisconnectedError()),
      { discard: true },
    );
    yield* Queue.shutdown(queue);
  });

  const disconnect = Effect.fn("PreviewAutomationBroker.disconnect")(function* (
    clientId: string,
    queue: ClientConnection["queue"],
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const removed = yield* SynchronizedRef.modify(state, (current) => {
      const next = removeConnectionFromState(current, clientId, queue);
      return [next, { ...next.state, hostLostAtMs: nowMs }] as const;
    });
    yield* routingChanged;
    yield* closeConnection(queue, removed);
  });

  const acquireConnection = Effect.fn("PreviewAutomationBroker.acquireConnection")(function* (
    host: PreviewAutomationHost,
    sessionId: AuthSessionId | undefined,
  ) {
    const clientId = host.clientId;
    const queue = yield* Queue.bounded<PreviewAutomationStreamEvent>(
      PREVIEW_AUTOMATION_HOST_QUEUE_CAPACITY,
    );
    const connectionId = yield* crypto.randomUUIDv4.pipe(Effect.orDie);
    const connection: ClientConnection = {
      clientId,
      connectionId,
      environmentId: host.environmentId,
      supportedOperations: new Set(host.supportedOperations ?? PREVIEW_AUTOMATION_V1_OPERATIONS),
      environmentLocal: host.environmentLocal ?? false,
      sessionId,
      streamsPreviewMedia: host.streamsPreviewMedia ?? false,
      manageCredentials: host.manageCredentials ?? false,
      focused: false,
      focusOrder: 0,
      queue,
    };
    const registration = yield* SynchronizedRef.modify(
      state,
      (
        current,
      ): readonly [
        {
          readonly rejected: boolean;
          readonly previousConnection: ClientConnection | undefined;
          readonly removed: RemovedConnection;
          readonly registeredConnection: ClientConnection;
        },
        BrokerState,
      ] => {
        const previousConnection = current.clients.get(clientId);
        if (
          previousConnection &&
          previousConnection.sessionId !== undefined &&
          sessionId !== undefined &&
          previousConnection.sessionId !== sessionId
        ) {
          return [
            {
              rejected: true,
              previousConnection: undefined,
              removed: { state: current, disconnected: [], disconnectedVault: [] },
              registeredConnection: connection,
            },
            current,
          ];
        }
        const removed: RemovedConnection = previousConnection
          ? removeConnectionFromState(current, clientId, previousConnection.queue)
          : { state: current, disconnected: [], disconnectedVault: [] };
        const clients = new Map(removed.state.clients);
        const focusSequence = removed.state.focusSequence + 1;
        const registeredConnection = { ...connection, focusOrder: focusSequence };
        clients.set(clientId, registeredConnection);
        return [
          {
            rejected: false,
            previousConnection,
            removed,
            registeredConnection,
          },
          { ...removed.state, clients, focusSequence },
        ];
      },
    );
    if (registration.rejected) {
      yield* Queue.shutdown(queue);
      return null;
    }
    yield* Queue.offer(queue, { type: "connected", connectionId });
    yield* routingChanged;
    if (registration.previousConnection) {
      yield* closeConnection(registration.previousConnection.queue, registration.removed);
    }
    return registration.registeredConnection;
  });

  const connect: PreviewAutomationBrokerService["connect"] = Effect.fn(
    "PreviewAutomationBroker.connect",
  )((host, sessionId) =>
    Effect.succeed(
      Stream.unwrap(
        Effect.acquireRelease(acquireConnection(host, sessionId), (connection) =>
          connection === null ? Effect.void : disconnect(connection.clientId, connection.queue),
        ).pipe(
          Effect.map((connection) =>
            connection === null ? Stream.empty : Stream.fromQueue(connection.queue),
          ),
        ),
      ),
    ),
  );

  const focusHost: PreviewAutomationBrokerService["focusHost"] = Effect.fn(
    "PreviewAutomationBroker.focusHost",
  )(function* (host, sessionId) {
    yield* SynchronizedRef.update(state, (current) => {
      const currentHost = current.clients.get(host.clientId);
      if (
        !currentHost ||
        currentHost.environmentId !== host.environmentId ||
        currentHost.connectionId !== host.connectionId ||
        (currentHost.sessionId !== undefined &&
          sessionId !== undefined &&
          currentHost.sessionId !== sessionId)
      ) {
        return current;
      }
      const clients = new Map(current.clients);
      const focusSequence = host.focused ? current.focusSequence + 1 : current.focusSequence;
      clients.set(host.clientId, {
        ...currentHost,
        focused: host.focused,
        focusOrder: host.focused ? focusSequence : currentHost.focusOrder,
      });
      return { ...current, clients, focusSequence };
    });
    yield* routingChanged;
  });

  const respond: PreviewAutomationBrokerService["respond"] = Effect.fn(
    "PreviewAutomationBroker.respond",
  )(function* (response, sessionId) {
    const vaultPending = yield* SynchronizedRef.modify(state, (current) => {
      const entry = current.vaultPending.get(response.requestId);
      if (
        !entry ||
        entry.clientId !== response.clientId ||
        entry.connectionId !== response.connectionId ||
        (entry.sessionId !== undefined && sessionId !== undefined && entry.sessionId !== sessionId)
      ) {
        return [undefined, current] as const;
      }
      const next = new Map(current.vaultPending);
      next.delete(response.requestId);
      return [entry, { ...current, vaultPending: next }] as const;
    });
    if (vaultPending) {
      yield* response.ok
        ? Deferred.succeed(vaultPending.deferred, response.result)
        : Deferred.fail(
            vaultPending.deferred,
            credentialVaultRejection(response.error?.message ?? ""),
          );
      return;
    }
    const pending = yield* SynchronizedRef.modify(state, (current) => {
      const entry = current.pending.get(response.requestId);
      if (
        !entry ||
        entry.context.clientId !== response.clientId ||
        entry.context.connectionId !== response.connectionId ||
        (entry.sessionId !== undefined && sessionId !== undefined && entry.sessionId !== sessionId)
      ) {
        return [undefined, current] as const;
      }
      const next = new Map(current.pending);
      next.delete(response.requestId);
      return [entry, { ...current, pending: next }] as const;
    });
    if (!pending) return;
    if (response.ok) {
      yield* Deferred.succeed(pending.deferred, response.result);
    } else {
      yield* Deferred.fail(
        pending.deferred,
        response.error
          ? classifyResponseError(pending.context, response.error)
          : new PreviewAutomationMalformedResponseError(pending.context),
      );
    }
  });

  return {
    mediaHostFor,
    connect,
    focusHost,
    respond,
  };
}
