import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { runtime, runtimeContextLayer } from "./runtime";

const assertCryptoService = Effect.gen(function* () {
  const crypto = yield* Crypto.Crypto;
  const bytes = yield* crypto.randomBytes(16);
  const digest = yield* crypto.digest("SHA-256", bytes);

  expect(bytes).toHaveLength(16);
  expect(digest).toHaveLength(32);
});

describe("renderer runtime", () => {
  it("provides browser crypto directly", async () => {
    await runtime.runPromise(assertCryptoService);
  });

  it.effect("preserves browser crypto when embedded in the connection runtime", () =>
    assertCryptoService.pipe(Effect.provide(runtimeContextLayer)),
  );

  it.effect(
    "fails with a descriptive PlatformError when crypto.subtle is unavailable on plain HTTP",
    () =>
      Effect.gen(function* () {
        const crypto = yield* Crypto.Crypto;
        const originalCrypto = globalThis.crypto;
        vi.stubGlobal("crypto", {
          getRandomValues: originalCrypto.getRandomValues.bind(originalCrypto),
          subtle: undefined,
        });
        try {
          const result = yield* crypto
            .digest("SHA-256", new Uint8Array([1, 2, 3]))
            .pipe(Effect.result);
          expect(result._tag).toBe("Failure");
          if (result._tag === "Failure") {
            expect(String(result.failure.cause)).toContain("secure context");
          }
        } finally {
          vi.unstubAllGlobals();
        }
      }).pipe(Effect.provide(runtimeContextLayer)),
  );
});
