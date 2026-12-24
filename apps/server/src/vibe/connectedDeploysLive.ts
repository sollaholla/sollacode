import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  HttpBody,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/unstable/http";

import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { authenticateRawRouteWithScope, readBoundedJson } from "../http.ts";
import { RelayedEnvironments } from "../relay/RelayedEnvironments.ts";
import { relayUpstreamUrl, renewRelayCredential } from "../relay/relayRoute.ts";
import { collectUint8StreamText } from "../stream/collectUint8StreamText.ts";
import {
  cleanConnectedRequest,
  CONNECTED_DEPLOY_MAX_REQUEST_BYTES,
  CONNECTED_DEPLOY_MAX_RESPONSE_BYTES,
  CONNECTED_DEPLOY_PATH,
  type ConnectedDeployAnswer,
  connectedEntries,
  ConnectedDeployRequest,
  ConnectedDeployResponse,
  outgoingRequest,
  VibeConnectedComputers,
} from "./connectedDeploys.ts";
import { VibeScheduler } from "./VibeScheduler.ts";

const CHECK_TIMEOUT = Duration.seconds(4);
const decodeResponse = Schema.decodeUnknownOption(ConnectedDeployResponse);
const encodeRequest = Schema.encodeSync(ConnectedDeployRequest);
const encodeResponse = Schema.encodeSync(ConnectedDeployResponse);

const OFFLINE: ConnectedDeployAnswer = { kind: "offline" };
const UNSUPPORTED: ConnectedDeployAnswer = { kind: "unsupported" };

export const makeVibeConnectedComputers = Effect.gen(function* () {
  const relays = yield* RelayedEnvironments;
  const http = yield* HttpClient.HttpClient;
  const environment = yield* ServerEnvironment;

  return VibeConnectedComputers.of({
    list: relays.sources.pipe(
      Effect.map((sources) =>
        sources
          .map(({ environmentId, label }) => ({ environmentId, label }))
          .toSorted((left, right) => left.label.localeCompare(right.label)),
      ),
    ),
    check: (environmentId, request) =>
      Effect.gen(function* () {
        const source = Option.getOrNull(yield* relays.get(environmentId));
        if (source === null) return OFFLINE;
        const { label } = yield* environment.getDescriptor;
        const body = encodeRequest(outgoingRequest(request, label));
        const send = (token: string) =>
          http.execute(
            HttpClientRequest.post(
              relayUpstreamUrl(source.httpBaseUrl, CONNECTED_DEPLOY_PATH, "", "http"),
              {
                headers: { authorization: `Bearer ${token}` },
                body: HttpBody.jsonUnsafe(body),
              },
            ),
          );
        let response = yield* send(source.bearerToken);
        if (response.status === 401) {
          const renewed = Option.getOrNull(
            yield* renewRelayCredential(source.httpBaseUrl, source.bearerToken).pipe(Effect.option),
          );
          if (renewed !== null) {
            yield* Stream.runDrain(response.stream).pipe(Effect.ignoreCause({ log: false }));
            yield* relays.renewToken(environmentId, source.bearerToken, renewed);
            response = yield* send(renewed);
          }
        }
        if (response.status !== 200) {
          yield* Stream.runDrain(response.stream).pipe(Effect.ignoreCause({ log: false }));
          return response.status >= 500 ? OFFLINE : UNSUPPORTED;
        }
        const { text, truncated } = yield* collectUint8StreamText({
          stream: response.stream,
          maxBytes: CONNECTED_DEPLOY_MAX_RESPONSE_BYTES,
        });
        if (truncated) return UNSUPPORTED;
        return Option.match(decodeResponse(parseJson(text)), {
          onNone: () => UNSUPPORTED,
          onSome: ({ entries }): ConnectedDeployAnswer => ({
            kind: "running",
            entries: connectedEntries({ environmentId }, entries),
          }),
        });
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.timeout(CHECK_TIMEOUT),
        Effect.catchCause((cause) =>
          Effect.logDebug("vibe.deploy.connected-check-failed", { environmentId, cause }).pipe(
            Effect.as(OFFLINE),
          ),
        ),
      ),
  });
});

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

export const VibeConnectedComputersLive = Layer.effect(
  VibeConnectedComputers,
  makeVibeConnectedComputers,
);

/** Where a computer about to deploy asks this one what Vibe work the install would interrupt. */
export const connectedDeployRouteLayer = HttpRouter.add(
  "POST",
  CONNECTED_DEPLOY_PATH,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope, {
      requireJsonContentType: true,
    });
    const parsed = yield* readBoundedJson(
      yield* HttpServerRequest.HttpServerRequest,
      ConnectedDeployRequest,
      CONNECTED_DEPLOY_MAX_REQUEST_BYTES,
    ).pipe(
      Effect.map(cleanConnectedRequest),
      Effect.match({
        onSuccess: (value) =>
          value === null
            ? { ok: false as const, reason: "invalid" as const }
            : { ok: true as const, value },
        onFailure: (reason) => ({ ok: false as const, reason }),
      }),
    );
    if (!parsed.ok) {
      return parsed.reason === "too_large"
        ? HttpServerResponse.text("Request body is too large.", { status: 413 })
        : HttpServerResponse.text("That is not a connected deploy request.", { status: 400 });
    }
    const scheduler = yield* VibeScheduler;
    return yield* scheduler.answerConnectedDeploy(parsed.value).pipe(
      Effect.map((entries) => HttpServerResponse.jsonUnsafe(encodeResponse({ entries }))),
      Effect.catchCause((cause) =>
        Effect.logWarning("vibe.deploy.connected-answer-failed", { cause }).pipe(
          Effect.as(
            HttpServerResponse.text("Running Vibe work could not be read.", { status: 500 }),
          ),
        ),
      ),
    );
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      HttpRequestSecurityError: HttpServerRespondable.toResponse,
    }),
  ),
);
