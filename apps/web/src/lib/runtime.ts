import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Crypto from "effect/Crypto";
import type * as Effect from "effect/Effect";
import * as EffectRuntime from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Socket from "effect/unstable/socket/Socket";

import { remoteHttpClientLayer } from "@t3tools/client-runtime/rpc";
import * as PrimaryEnvironmentHttpClient from "../environments/primary/httpClient";
import { primaryEnvironmentHttpLayer } from "../environments/primary/httpLayer";

const httpClientLayer = remoteHttpClientLayer((input, init) => globalThis.fetch(input, init));
const browserCryptoLayer = Layer.succeed(
  Crypto.Crypto,
  Crypto.make({
    randomBytes: (size) => globalThis.crypto.getRandomValues(new Uint8Array(size)),
    digest: (algorithm, data) => {
      const subtle = globalThis.crypto?.subtle;
      if (!subtle || typeof subtle.digest !== "function") {
        return EffectRuntime.fail(
          PlatformError.systemError({
            _tag: "Unknown",
            module: "BrowserCrypto",
            method: "digest",
            cause: new Error(
              "Web Crypto subtle.digest requires a secure context (HTTPS or localhost).",
            ),
          }),
        );
      }
      return EffectRuntime.tryPromise({
        try: async () =>
          new Uint8Array(await subtle.digest(algorithm, data as Uint8Array<ArrayBuffer>)),
        catch: (cause) =>
          PlatformError.systemError({
            _tag: "Unknown",
            module: "BrowserCrypto",
            method: "digest",
            cause,
          }),
      });
    },
  }),
);

type RuntimeLayerSource =
  | typeof httpClientLayer
  | typeof Socket.layerWebSocketConstructorGlobal
  | typeof browserCryptoLayer;

const primaryHttpRuntime = ManagedRuntime.make(
  PrimaryEnvironmentHttpClient.layer.pipe(Layer.provide(primaryEnvironmentHttpLayer)),
);

export type PrimaryHttpEffectRunner = <A, E>(
  effect: Effect.Effect<A, E, PrimaryEnvironmentHttpClient.PrimaryEnvironmentHttpClient>,
) => Promise<A>;

const livePrimaryHttpRunner: PrimaryHttpEffectRunner = (effect) =>
  primaryHttpRuntime.runPromise(effect);

let primaryHttpRunner = livePrimaryHttpRunner;

export const runPrimaryHttp = <A, E>(
  effect: Effect.Effect<A, E, PrimaryEnvironmentHttpClient.PrimaryEnvironmentHttpClient>,
) => primaryHttpRunner(effect);

export function __setPrimaryHttpRunnerForTests(runner?: PrimaryHttpEffectRunner): void {
  primaryHttpRunner = runner ?? livePrimaryHttpRunner;
}

const runtimeLayer = Layer.mergeAll(
  httpClientLayer,
  Socket.layerWebSocketConstructorGlobal,
  browserCryptoLayer,
);

export const runtime: ManagedRuntime.ManagedRuntime<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = ManagedRuntime.make(runtimeLayer);

export const runtimeContextLayer: Layer.Layer<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = Layer.effectContext(runtime.contextEffect);
