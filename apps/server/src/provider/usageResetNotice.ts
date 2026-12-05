import { AuthOrchestrationOperateScope, ProviderDriverKind } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  HttpBody,
  HttpClient,
  HttpClientRequest,
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/unstable/http";

import { authenticateRawRouteWithScope } from "../http.ts";
import { RelayedEnvironments } from "../relay/RelayedEnvironments.ts";
import { relayUpstreamUrl, renewRelayCredential } from "../relay/relayRoute.ts";
import { ProviderRegistry } from "./Services/ProviderRegistry.ts";

/**
 * Usage resets travel between connected computers: when one computer uses a
 * reset for an account, every computer it is connected to re-reads that
 * account's usage at once instead of showing the old figure until its next
 * scheduled read.
 */
export const USAGE_RESET_NOTICE_PATH = "/api/provider-usage/reset-notice";

export const UsageResetNotice = Schema.Struct({
  driver: ProviderDriverKind,
  /** The account the reset was used on; null re-reads every login of `driver`. */
  email: Schema.NullOr(Schema.String),
});
export type UsageResetNotice = typeof UsageResetNotice.Type;

const decodeNotice = Schema.decodeUnknownEffect(UsageResetNotice);

const NOTICE_TIMEOUT = Duration.seconds(10);
const USAGE_RESET_NOTICE_MAX_BODY_BYTES = 64 * 1024;

/** Where a connected computer tells this one that it used a usage reset. */
export const usageResetNoticeRouteLayer = HttpRouter.add(
  "POST",
  USAGE_RESET_NOTICE_PATH,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope, {
      requireJsonContentType: true,
    });
    const request = yield* HttpServerRequest.HttpServerRequest;
    const notice = yield* request.json.pipe(
      Effect.provideService(
        HttpIncomingMessage.MaxBodySize,
        FileSystem.Size(USAGE_RESET_NOTICE_MAX_BODY_BYTES),
      ),
      Effect.flatMap(decodeNotice),
      Effect.option,
    );
    if (Option.isNone(notice)) {
      return HttpServerResponse.text("That is not a usage reset notice.", { status: 400 });
    }
    const registry = yield* ProviderRegistry;
    const refreshed = yield* registry.applyUsageResetNotice(notice.value);
    return HttpServerResponse.jsonUnsafe({ refreshed: refreshed.length });
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      HttpRequestSecurityError: HttpServerRespondable.toResponse,
    }),
  ),
);

/**
 * Tells every computer this one is connected to that a usage reset was used.
 * Best effort: a computer that is offline, refuses, or runs an older version
 * keeps its scheduled reads.
 */
export const announceUsageReset = Effect.fn("announceUsageReset")(function* (
  notice: UsageResetNotice,
) {
  const http = yield* HttpClient.HttpClient;
  const relays = yield* RelayedEnvironments;
  const sources = yield* relays.sources;
  yield* Effect.forEach(
    sources,
    (source) => {
      const send = (bearerToken: string) =>
        http.execute(
          HttpClientRequest.post(
            relayUpstreamUrl(source.httpBaseUrl, USAGE_RESET_NOTICE_PATH, "", "http"),
            {
              headers: { authorization: `Bearer ${bearerToken}` },
              body: HttpBody.jsonUnsafe(Schema.encodeSync(UsageResetNotice)(notice)),
            },
          ),
        );
      return Effect.gen(function* () {
        const response = yield* send(source.bearerToken);
        if (response.status !== 401) return response.status;
        const renewed = yield* renewRelayCredential(source.httpBaseUrl, source.bearerToken);
        yield* relays.renewToken(source.environmentId, source.bearerToken, renewed);
        return (yield* send(renewed)).status;
      }).pipe(
        Effect.timeout(NOTICE_TIMEOUT),
        Effect.tap((status) =>
          Effect.logDebug("usage reset notice sent", { computer: source.label, status }),
        ),
        Effect.catchCause((cause) =>
          Effect.logDebug("usage reset notice not delivered", { computer: source.label, cause }),
        ),
      );
    },
    { concurrency: "unbounded", discard: true },
  );
});
