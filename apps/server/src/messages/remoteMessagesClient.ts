import { VmAgentMessagesError, type RelayedEnvironmentSource } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpBody, HttpClient, HttpClientRequest, HttpIncomingMessage } from "effect/unstable/http";

import type { RelayedEnvironments } from "../relay/RelayedEnvironments.ts";
import { relayUpstreamUrl, renewRelayCredential } from "../relay/relayRoute.ts";
import {
  REMOTE_MESSAGES_MAX_BODY_BYTES,
  REMOTE_MESSAGES_PATH,
  type RemoteMessagesRequest,
  RemoteMessagesResponse,
} from "./remoteMessagesProtocol.ts";

const decodeResponse = Schema.decodeUnknownEffect(RemoteMessagesResponse);
const isMessagesError = Schema.is(VmAgentMessagesError);

export const makeRemoteMessagesClient = (
  relays: RelayedEnvironments["Service"],
  http: HttpClient.HttpClient,
) =>
  Effect.fn("RemoteMessages.request")(function* (
    source: RelayedEnvironmentSource,
    request: RemoteMessagesRequest,
  ) {
    const failed = (detail: string) => new VmAgentMessagesError({ detail });
    const url = relayUpstreamUrl(source.httpBaseUrl, REMOTE_MESSAGES_PATH, "", "http");
    const send = (token: string) =>
      http.execute(
        HttpClientRequest.post(url, {
          headers: { authorization: `Bearer ${token}` },
          body: HttpBody.jsonUnsafe(request),
        }),
      );
    const exchange = Effect.gen(function* () {
      let response = yield* send(source.bearerToken);
      if (response.status === 401) {
        const renewed = yield* renewRelayCredential(source.httpBaseUrl, source.bearerToken).pipe(
          Effect.option,
        );
        if (Option.isSome(renewed)) {
          yield* relays.renewToken(source.environmentId, source.bearerToken, renewed.value);
          response = yield* send(renewed.value);
        }
      }
      if (response.status === 404)
        return yield* failed("Update Solla Code on the other computer to use Messages.");
      if (response.status === 401 || response.status === 403) {
        return yield* failed("Reconnect the other computer in Settings › Connections.");
      }
      if (response.status !== 200)
        return yield* failed("The other computer couldn't process the Messages request.");
      return yield* decodeResponse(
        yield* response.json.pipe(
          Effect.provideService(
            HttpIncomingMessage.MaxBodySize,
            FileSystem.Size(REMOTE_MESSAGES_MAX_BODY_BYTES),
          ),
        ),
      );
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.timeout(
        request.action === "deliver" && (request.images?.length ?? 0) > 0
          ? "30 seconds"
          : request.action === "sync"
            ? "20 seconds"
            : "5 seconds",
      ),
      Effect.mapError((error) =>
        isMessagesError(error) ? error : failed("Couldn't reach Messages on the other computer."),
      ),
    );
    return yield* exchange;
  });
