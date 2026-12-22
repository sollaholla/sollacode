import {
  IsoDateTime,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ProviderSession,
} from "@t3tools/contracts";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ProviderSessionDirectoryPersistenceError } from "../../Errors.ts";
import type * as ProviderSessionDirectory from "../../Services/ProviderSessionDirectory.ts";
import { makeProviderSessionLifecycle } from "./sessionLifecycle.ts";
import type { ProviderServiceRuntime } from "./serviceRuntime.ts";

const claude = ProviderDriverKind.make("claude");
const claudeInstance = ProviderInstanceId.make("claude");

function session(threadId: string): ProviderSession {
  return {
    provider: claude,
    providerInstanceId: claudeInstance,
    status: "ready",
    runtimeMode: "full-access",
    threadId: ThreadId.make(threadId),
    createdAt: IsoDateTime.make("2026-12-21T00:00:00.000Z"),
    updatedAt: IsoDateTime.make("2026-12-21T00:00:00.000Z"),
  };
}

function binding(threadId: string): ProviderSessionDirectory.ProviderRuntimeBinding {
  return {
    threadId: ThreadId.make(threadId),
    provider: claude,
    providerInstanceId: claudeInstance,
    resumeCursor: { sessionId: `native-${threadId}` },
  };
}

/**
 * The smallest runtime `listSessions` needs: a directory and the live adapter
 * list. Every other `ProviderServiceRuntime` member is unused by this method.
 */
function makeListSessions(input: {
  readonly activeSessions: ReadonlyArray<ProviderSession>;
  readonly persistedThreadIds: ReadonlyArray<string>;
  readonly getBinding: (
    threadId: ThreadId,
  ) => Effect.Effect<
    Option.Option<ProviderSessionDirectory.ProviderRuntimeBinding>,
    ProviderSessionDirectoryPersistenceError
  >;
}) {
  const calls = { listThreadIds: 0, getBinding: [] as Array<string> };
  const directory: Pick<
    ProviderSessionDirectory.ProviderSessionDirectoryShape,
    "getBinding" | "listThreadIds"
  > = {
    listThreadIds: () =>
      Effect.sync(() => {
        calls.listThreadIds += 1;
        return input.persistedThreadIds.map((threadId) => ThreadId.make(threadId));
      }),
    getBinding: (threadId) =>
      Effect.suspend(() => {
        calls.getBinding.push(threadId);
        return input.getBinding(threadId);
      }),
  };
  const adapter = {
    provider: claude,
    listSessions: () => Effect.succeed(input.activeSessions),
  };
  const runtime = {
    directory,
    getAdapterEntries: Effect.succeed([[claudeInstance, adapter]]),
  } as unknown as ProviderServiceRuntime;
  return { listSessions: makeProviderSessionLifecycle(runtime).listSessions, calls };
}

describe("ProviderService.listSessions", () => {
  it.effect("queries bindings only for active sessions, never one per saved thread", () =>
    Effect.gen(function* () {
      const persistedThreadIds = Array.from({ length: 1_000 }, (_, index) => `saved-${index}`);
      const { listSessions, calls } = makeListSessions({
        activeSessions: [session("saved-7"), session("saved-911")],
        persistedThreadIds,
        getBinding: (threadId) => Effect.succeed(Option.some(binding(threadId))),
      });

      const sessions = yield* listSessions();

      expect(calls.listThreadIds).toBe(0);
      expect(calls.getBinding.toSorted()).toEqual(["saved-7", "saved-911"]);
      expect(sessions.map((entry) => entry.threadId)).toEqual(["saved-7", "saved-911"]);
      // The binding merge still applies: the persisted resume cursor fills in
      // for an adapter session that reports none.
      expect(sessions[0]?.resumeCursor).toEqual({ sessionId: "native-saved-7" });
    }),
  );

  it.effect("passes a session through unmerged when its one binding row is unreadable", () =>
    Effect.gen(function* () {
      const { listSessions } = makeListSessions({
        activeSessions: [session("healthy"), session("corrupt")],
        persistedThreadIds: ["healthy", "corrupt"],
        getBinding: (threadId) =>
          threadId === "corrupt"
            ? Effect.fail(
                new ProviderSessionDirectoryPersistenceError({
                  operation: "getBinding",
                  detail: "unreadable row",
                }),
              )
            : Effect.succeed(Option.some(binding(threadId))),
      });

      const sessions = yield* listSessions();

      expect(sessions.map((entry) => entry.threadId).toSorted()).toEqual(["corrupt", "healthy"]);
      const corrupt = sessions.find((entry) => entry.threadId === "corrupt");
      const healthy = sessions.find((entry) => entry.threadId === "healthy");
      expect(corrupt?.resumeCursor).toBeUndefined();
      expect(healthy?.resumeCursor).toEqual({ sessionId: "native-healthy" });
    }),
  );
});
