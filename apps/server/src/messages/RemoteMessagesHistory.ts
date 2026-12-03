import * as NodeCrypto from "node:crypto";

import { VmAgentMessagesError, type VmAgentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type {
  RemoteMessagesHistoryAnswer,
  RemoteMessagesHistoryQuery,
  RemoteMessagesHistoryRequest,
} from "./remoteMessagesProtocol.ts";

function makeHistory() {
  const pending = new Map<
    string,
    {
      readonly routeId: string;
      readonly vmAgentId: VmAgentId;
      readonly query: RemoteMessagesHistoryQuery;
      readonly reply: Deferred.Deferred<RemoteMessagesHistoryAnswer>;
    }
  >();

  return {
    request: Effect.fn("RemoteMessagesHistory.request")(function* (
      routeId: string,
      vmAgentId: VmAgentId,
      query: RemoteMessagesHistoryQuery,
    ) {
      const id = NodeCrypto.randomUUID();
      const reply = yield* Deferred.make<RemoteMessagesHistoryAnswer>();
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          if (pending.size >= 32 || pendingFor(routeId, vmAgentId).length >= 4) return false;
          pending.set(id, { routeId, vmAgentId, query, reply });
          return true;
        }),
        (registered) =>
          registered
            ? Deferred.await(reply).pipe(
                Effect.timeoutOrElse({
                  duration: "40 seconds",
                  orElse: () =>
                    Effect.fail(
                      new VmAgentMessagesError({
                        detail:
                          "The Mac didn't answer the Messages history request. Check that Messages is connected and both computers are up to date.",
                      }),
                    ),
                }),
              )
            : Effect.fail(
                new VmAgentMessagesError({
                  detail: "Too many Messages history requests are waiting. Try again shortly.",
                }),
              ),
        (registered) =>
          Effect.sync(() => {
            if (registered) pending.delete(id);
          }),
      );
    }),
    pending: pendingFor,
    complete: (
      routeId: string,
      vmAgentId: VmAgentId,
      id: string,
      answer: RemoteMessagesHistoryAnswer,
    ) =>
      Effect.suspend(() => {
        const entry = pending.get(id);
        if (
          entry === undefined ||
          entry.routeId !== routeId ||
          entry.vmAgentId !== vmAgentId ||
          (answer.kind !== "error" && answer.kind !== entry.query.kind)
        )
          return Effect.void;
        return Deferred.succeed(entry.reply, answer).pipe(Effect.asVoid);
      }),
  };

  function pendingFor(
    routeId: string,
    vmAgentId: VmAgentId,
  ): ReadonlyArray<RemoteMessagesHistoryRequest> {
    return [...pending].flatMap(([id, entry]) =>
      entry.routeId === routeId && entry.vmAgentId === vmAgentId
        ? [{ id, query: entry.query }]
        : [],
    );
  }
}

export class RemoteMessagesHistory extends Context.Service<
  RemoteMessagesHistory,
  ReturnType<typeof makeHistory>
>()("t3/messages/RemoteMessagesHistory") {}

export const remoteMessagesHistoryLayer = Layer.sync(RemoteMessagesHistory, makeHistory);
