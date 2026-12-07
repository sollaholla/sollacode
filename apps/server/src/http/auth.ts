import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  AuthVmOperateScope,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpIncomingMessage, HttpServerRequest } from "effect/unstable/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import { enforceMutatingRouteSecurity } from "../httpSecurity.ts";

export const JSON_CONTROL_ROUTE_MAX_BODY_BYTES = 512 * 1024;

/**
 * Reads an HTTP request body as UTF-8 text while enforcing `maxBytes` across
 * both Node streams (`MaxBodySize`) and Web `Request` adapters (`Buffer.byteLength`).
 */
export const readBoundedText = (
  request: HttpServerRequest.HttpServerRequest,
  maxBytes: number,
): Effect.Effect<string, "too_large"> =>
  request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, FileSystem.Size(maxBytes)),
    Effect.mapError(() => "too_large" as const),
    Effect.filterOrFail(
      (text) => Buffer.byteLength(text, "utf8") <= maxBytes,
      () => "too_large" as const,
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
