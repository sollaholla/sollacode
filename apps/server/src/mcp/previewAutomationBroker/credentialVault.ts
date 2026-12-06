import type { PreviewCredentialVaultError } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { credentialVaultError, desktopDisconnectedError } from "./errorClassification.ts";
import {
  BROKER_DEADLINE_MARGIN_MS,
  CREDENTIAL_VAULT_TIMEOUT_MS,
  type BrokerRuntime,
  type PreviewAutomationBrokerService,
} from "./types.ts";

export function makeCredentialVaultOperations(runtime: BrokerRuntime) {
  const { state } = runtime;

  const manageCredentials: PreviewAutomationBrokerService["manageCredentials"] = Effect.fn(
    "PreviewAutomationBroker.manageCredentials",
  )(function* (input) {
    const timeoutMs = input.timeoutMs ?? CREDENTIAL_VAULT_TIMEOUT_MS;
    const deferred = yield* Deferred.make<unknown, PreviewCredentialVaultError>();
    // Only the desktop running on the environment's own machine: its vault is
    // the one agents' fills read from. Another desktop viewing this
    // environment keeps a different vault on a different computer.
    const route = yield* SynchronizedRef.modify(state, (current) => {
      const connection = Array.from(current.clients.values())
        .filter(
          (host) =>
            host.environmentId === input.environmentId &&
            host.environmentLocal &&
            host.manageCredentials,
        )
        .sort(
          (left, right) =>
            Number(right.focused) - Number(left.focused) || right.focusOrder - left.focusOrder,
        )[0];
      if (!connection) return [undefined, current] as const;
      const requestId = `credential-vault-${current.requestSequence}`;
      const vaultPending = new Map(current.vaultPending);
      vaultPending.set(requestId, {
        queue: connection.queue,
        clientId: connection.clientId,
        connectionId: connection.connectionId,
        sessionId: connection.sessionId,
        deferred,
      });
      return [
        { connection, requestId },
        { ...current, vaultPending, requestSequence: current.requestSequence + 1 },
      ] as const;
    });
    if (!route) {
      return yield* credentialVaultError(
        "desktopUnavailable",
        "Saved passwords are kept by the Solla Code desktop app on the computer running this environment, and it isn't connected. Open the desktop app there, then try again.",
      );
    }
    const { connection, requestId } = route;
    const removePending = SynchronizedRef.update(state, (next) => {
      if (!next.vaultPending.has(requestId)) return next;
      const vaultPending = new Map(next.vaultPending);
      vaultPending.delete(requestId);
      return { ...next, vaultPending };
    });
    const expiresAt = (yield* Effect.clockWith((clock) => clock.currentTimeMillis)) + timeoutMs;
    const result = yield* Effect.gen(function* () {
      const offered = yield* Queue.offer(connection.queue, {
        type: "credentialVault",
        connectionId: connection.connectionId,
        request: { requestId, command: input.command, expiresAt },
      });
      if (!offered) {
        const completion = yield* Deferred.poll(deferred);
        if (Option.isSome(completion)) return yield* completion.value;
        return yield* desktopDisconnectedError();
      }
      return yield* Deferred.await(deferred);
    }).pipe(
      Effect.timeoutOption(timeoutMs + BROKER_DEADLINE_MARGIN_MS),
      Effect.ensuring(removePending),
    );
    return yield* Option.match(result, {
      onNone: () =>
        Effect.fail(
          credentialVaultError("timeout", "The desktop app didn't answer in time. Try again."),
        ),
      onSome: Effect.succeed,
    });
  });

  return { manageCredentials };
}
