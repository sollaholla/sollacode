import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/unstable/http";

import { authenticateRawRouteWithScope, readBoundedJson } from "../../../http.ts";
import { type ConsultAskLog, handleRemoteConsult } from "./handlers.ts";
import { REMOTE_CONSULT_PATH, RemoteConsultRequest, RemoteConsultResponse } from "./types.ts";

const encodeResponse = Schema.encodeSync(RemoteConsultResponse);

const REMOTE_CONSULT_MAX_BODY_BYTES = 512 * 1024;
const REMOTE_ASK_LOG_TTL_MS = 10 * 60_000;
const REMOTE_ASK_LOG_MAX_ENTRIES = 500;

/** Asks from other computers, pruned to keep memory strictly bounded. */
const remoteAskLog: ConsultAskLog = new Map();

function pruneRemoteAskLog(now: number): void {
  const cutoff = now - REMOTE_ASK_LOG_TTL_MS;
  for (const [threadId, timestamps] of remoteAskLog) {
    const fresh = timestamps.filter((t) => t > cutoff);
    if (fresh.length === 0) {
      remoteAskLog.delete(threadId);
    } else if (fresh.length !== timestamps.length) {
      remoteAskLog.set(threadId, fresh);
    }
  }
  while (remoteAskLog.size > REMOTE_ASK_LOG_MAX_ENTRIES) {
    const oldestKey = remoteAskLog.keys().next().value;
    if (oldestKey === undefined) break;
    remoteAskLog.delete(oldestKey);
  }
}

/**
 * Where another computer's server sends a `workspace_consult` call for one of
 * its chats. Any client with this scope can already send a chat a message;
 * this adds nothing beyond saying who it is from, and that is recorded as
 * another chat, never as the person.
 */
export const remoteConsultRouteLayer = HttpRouter.add(
  "POST",
  REMOTE_CONSULT_PATH,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope, {
      requireJsonContentType: true,
    });
    const request = yield* HttpServerRequest.HttpServerRequest;
    const parsed = yield* readBoundedJson(
      request,
      RemoteConsultRequest,
      REMOTE_CONSULT_MAX_BODY_BYTES,
    ).pipe(
      Effect.match({
        onSuccess: (value) => ({ ok: true as const, value }),
        onFailure: (reason) => ({ ok: false as const, reason }),
      }),
    );
    if (!parsed.ok) {
      return parsed.reason === "too_large"
        ? HttpServerResponse.text("Request body is too large.", { status: 413 })
        : HttpServerResponse.text("That is not a consult request.", { status: 400 });
    }
    pruneRemoteAskLog(yield* Clock.currentTimeMillis);
    const response: RemoteConsultResponse = yield* handleRemoteConsult(
      parsed.value,
      remoteAskLog,
    ).pipe(
      Effect.map((result) => ({ ok: true as const, result })),
      Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
    );
    return HttpServerResponse.jsonUnsafe(encodeResponse(response));
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      HttpRequestSecurityError: HttpServerRespondable.toResponse,
    }),
  ),
);
