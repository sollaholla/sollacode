import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  AuthVmOperateScope,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { HttpIncomingMessage, HttpServerRequest } from "effect/unstable/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import { enforceMutatingRouteSecurity } from "../httpSecurity.ts";
import { isMaxBodySizeExceededError } from "./corsAndCompression.ts";

export const JSON_CONTROL_ROUTE_MAX_BODY_BYTES = 512 * 1024;

export type BoundedJsonError = "too_large" | "invalid";

function readWebRequestBoundedUtf8(
  webRequest: Request,
  maxBytes: number,
): Effect.Effect<string, BoundedJsonError> {
  if (!webRequest.body) {
    return Effect.succeed("");
  }
  return Effect.tryPromise({
    try: async () => {
      const reader = webRequest.body!.getReader();
      const chunks: Array<Uint8Array> = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error("maxBytes exceeded");
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return new TextDecoder().decode(merged);
    },
    catch: (error): BoundedJsonError =>
      error instanceof Error && error.message.includes("maxBytes exceeded")
        ? "too_large"
        : "invalid",
  });
}

function readBoundedUtf8Text(
  request: HttpServerRequest.HttpServerRequest,
  maxBytes: number,
): Effect.Effect<string, BoundedJsonError> {
  return Effect.gen(function* () {
    const declaredLength = request.headers["content-length"];
    if (declaredLength !== undefined) {
      const declaredBytes = Number(declaredLength);
      if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
        return yield* Effect.fail("too_large" as const);
      }
    }
    if (typeof Request !== "undefined" && request.source instanceof Request) {
      return yield* readWebRequestBoundedUtf8(request.source, maxBytes);
    }
    const rawText = yield* request.text.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, FileSystem.Size(maxBytes)),
      Effect.mapError(
        (error): BoundedJsonError => (isMaxBodySizeExceededError(error) ? "too_large" : "invalid"),
      ),
    );
    if (Buffer.byteLength(rawText, "utf8") > maxBytes) {
      return yield* Effect.fail("too_large" as const);
    }
    return rawText;
  });
}

/**
 * Reads an HTTP request body as UTF-8 text while enforcing `maxBytes` across
 * both Node streams (`MaxBodySize`) and Web/Bun `Request` streams (incremental
 * byte cutoff + `Content-Length` pre-check).
 */
export const readBoundedText = (
  request: HttpServerRequest.HttpServerRequest,
  maxBytes: number,
): Effect.Effect<string, "too_large"> =>
  readBoundedUtf8Text(request, maxBytes).pipe(Effect.mapError(() => "too_large" as const));

/**
 * Reads and decodes a JSON request body while enforcing `maxBytes` across both
 * Node streams (`MaxBodySize`) and Web/Bun `Request` streams, keeping
 * `"too_large"` (HTTP 413) distinct from malformed JSON or schema errors
 * (`"invalid"`, HTTP 400).
 */
export const readBoundedJson = <A, I>(
  request: HttpServerRequest.HttpServerRequest,
  schema: Schema.Codec<A, I>,
  maxBytes: number,
): Effect.Effect<A, BoundedJsonError> =>
  readBoundedUtf8Text(request, maxBytes).pipe(
    Effect.flatMap((rawText) =>
      Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(rawText).pipe(
        Effect.mapError(() => "invalid" as const),
      ),
    ),
  );

export const authenticateRawRouteWithScope = (
  scope:
    | typeof AuthOrchestrationReadScope
    | typeof AuthOrchestrationOperateScope
    | typeof AuthTerminalOperateScope
    | typeof AuthVmOperateScope,
  options?: {
    readonly requireJsonContentType?: boolean | undefined;
    readonly rejectSimpleContentTypes?: boolean | undefined;
  },
) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
      Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
        failEnvironmentAuthInvalid(EnvironmentAuth.serverAuthCredentialReason(error)),
      ),
      Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
        failEnvironmentInternal("internal_error", error),
      ),
    );
    yield* enforceMutatingRouteSecurity(request, session, options);
    if (!session.scopes.includes(scope)) {
      return yield* failEnvironmentScopeRequired(scope);
    }
    return session;
  });
