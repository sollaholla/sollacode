import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { awaitDeferredWithAbort } from "./interactiveCallbacks.ts";

describe("awaitDeferredWithAbort", () => {
  it.effect("fires onAbort immediately when the AbortSignal is already aborted", () =>
    Effect.gen(function* () {
      const controller = new AbortController();
      controller.abort();

      const deferred = yield* Deferred.make<string>();
      const result = yield* awaitDeferredWithAbort(controller.signal, deferred, () => {
        Deferred.doneUnsafe(
          deferred,
          Effect.succeed("aborted-immediately").pipe(Effect.runSyncExit),
        );
      });
      expect(result).toBe("aborted-immediately");
    }),
  );

  it.effect("removes its abort event listener once the deferred completes normally", () =>
    Effect.gen(function* () {
      const controller = new AbortController();
      const removeSpy = vi.spyOn(controller.signal, "removeEventListener");

      const deferred = yield* Deferred.make<string>();
      yield* Deferred.succeed(deferred, "answered");

      const result = yield* awaitDeferredWithAbort(controller.signal, deferred, () => undefined);
      expect(result).toBe("answered");
      expect(removeSpy).toHaveBeenCalledTimes(1);
      expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    }),
  );
});
