/**
 * Spark's HTTP routes under `/api/spark`. Every route needs the bearer token
 * Spark got from pairing; reads need `orchestration:read`, sending and
 * answering `orchestration:operate`, and calls `vm:operate`.
 */
import { Effect, Exit, FileSystem, Layer, Option, Schema, Scope, Stream } from "effect";
import {
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/unstable/http";
import * as HttpServerRespondable from "effect/unstable/http/HttpServerRespondable";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AgentCallReplyInput,
  AuthVmOperateScope,
  type EnvironmentAuthInvalidError,
  type EnvironmentInternalError,
  type EnvironmentScopeRequiredError,
  SPARK_API_PREFIX,
  SparkDeviceRegisterInput,
  SparkError,
  SparkRespondInput,
  SparkHoldInput,
  SparkSendInput,
  SparkTeamPostInput,
  SparkSummarySettingsPatch,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  MessageId,
  ThreadId,
  type UploadChatImageAttachment,
} from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";

import { normalizeDispatchCommand } from "../orchestration/Normalizer.ts";

import * as SessionStore from "../auth/SessionStore.ts";
import { authenticateRawRouteWithScope } from "../http.ts";
import type { HttpRequestSecurityError } from "../httpSecurity.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { SparkPush } from "./SparkPush.ts";
import { replyToAgentCall } from "../vm/AgentCallReply.ts";
import { SparkService } from "./SparkService.ts";
import { SparkInbox, withAutoAnswers } from "./SparkInbox.ts";
import { getLinkPreview, getLinkPreviewImage } from "../linkPreview.ts";
import * as ServerConfig from "../config.ts";
import { fileViewResponseHeaders, resolveByteRange } from "../fileView.ts";
import { RELAY_HOP_HEADER } from "../relay/relayHeaders.ts";
import { readSparkImage, resolveSparkPdfFile } from "./sparkImages.ts";
import { sparkStream } from "./SparkStream.ts";

const PlaceCallInput = Schema.Struct({ vmAgentId: Schema.String.check(Schema.isMinLength(1)) });
const CallRef = Schema.Struct({ callId: Schema.String.check(Schema.isMinLength(1)) });
const DeviceLabel = Schema.Struct({ label: Schema.optional(Schema.String) });

const json = (body: unknown) =>
  HttpServerResponse.jsonUnsafe(body, { headers: { "cache-control": "no-store" } });

const badRequest = (message: string) => HttpServerResponse.jsonUnsafe({ message }, { status: 400 });

const relayForbiddenResponse = () =>
  HttpServerResponse.jsonUnsafe(
    {
      error: "relay_forbidden",
      message: "Spark session management is not available through a relay.",
    },
    { status: 403 },
  );

const isRelayedSparkRequest = Effect.map(
  HttpServerRequest.HttpServerRequest,
  (request) => request.headers[RELAY_HOP_HEADER] !== undefined,
);

/** Generous cap for Spark JSON requests including base64 photo uploads (up to 2 MB each). */
const SPARK_MAX_BODY_BYTES = 16 * 1024 * 1024;

/** Spark's own errors are written for the person; anything else stays generic. */
const respondToFailure = <R>(
  effect: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    | EnvironmentAuthInvalidError
    | EnvironmentInternalError
    | EnvironmentScopeRequiredError
    | HttpRequestSecurityError
    | SparkError,
    R
  >,
) =>
  effect.pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      HttpRequestSecurityError: HttpServerRespondable.toResponse,
      SparkError: (error) =>
        Effect.succeed(HttpServerResponse.jsonUnsafe({ message: error.message }, { status: 409 })),
    }),
  );

const body = <A, I>(schema: Schema.Codec<A, I>) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    return yield* request.json.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, FileSystem.Size(SPARK_MAX_BODY_BYTES)),
      Effect.flatMap(Schema.decodeUnknownEffect(schema)),
      Effect.option,
    );
  });

/**
 * Stores a message's photos the way the desktop composer's are stored (made
 * model-compatible and capped), through the same normalizer.
 */
export const storeSparkPhotos = (
  threadId: string,
  uploads: ReadonlyArray<UploadChatImageAttachment>,
) =>
  Effect.gen(function* () {
    const normalized = yield* normalizeDispatchCommand({
      type: "thread.turn.start",
      commandId: CommandId.make(NodeCrypto.randomUUID()),
      threadId: ThreadId.make(threadId),
      message: {
        messageId: MessageId.make(NodeCrypto.randomUUID()),
        role: "user",
        text: "",
        attachments: [...uploads],
      },
      runtimeMode: DEFAULT_RUNTIME_MODE,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdAt: DateTime.formatIso(yield* DateTime.now),
    });
    return normalized.type === "thread.turn.start" ? normalized.message.attachments : [];
  }).pipe(Effect.mapError((error) => new SparkError({ message: error.message })));

const threadIdParam = HttpRouter.params.pipe(Effect.map((params) => params.threadId ?? ""));

const beforeParam = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const before = new URL(request.url, "http://spark.local").searchParams.get("before");
  return before === null || before.length === 0 ? undefined : before;
});

const route = <R>(
  method: "GET" | "POST",
  path: string,
  handler: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    | EnvironmentAuthInvalidError
    | EnvironmentInternalError
    | EnvironmentScopeRequiredError
    | HttpRequestSecurityError
    | SparkError,
    R
  >,
) => HttpRouter.add(method, `${SPARK_API_PREFIX}${path}`, respondToFailure(handler));

const encoder = new TextEncoder();

const summarySettings = (settings: {
  readonly sparkSummariesEnabled: boolean;
  readonly sparkSummaryMaxChars: number;
}) => ({ enabled: settings.sparkSummariesEnabled, maxChars: settings.sparkSummaryMaxChars });

export const sparkRouteLayer = Layer.mergeAll(
  route(
    "GET",
    "/summary-settings",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
      const settings = yield* (yield* ServerSettingsService).getSettings.pipe(
        Effect.mapError(
          () => new SparkError({ message: "This computer couldn't read Spark's settings." }),
        ),
      );
      return json(summarySettings(settings));
    }),
  ),
  route(
    "POST",
    "/summary-settings",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope, {
        requireJsonContentType: true,
      });
      const input = yield* body(SparkSummarySettingsPatch);
      if (input._tag === "None") return badRequest("Those summary settings are out of range.");
      const updated = yield* (yield* ServerSettingsService)
        .updateSettings({
          ...(input.value.enabled === undefined
            ? {}
            : { sparkSummariesEnabled: input.value.enabled }),
          ...(input.value.maxChars === undefined
            ? {}
            : { sparkSummaryMaxChars: input.value.maxChars }),
        })
        .pipe(
          Effect.mapError(
            () => new SparkError({ message: "This computer couldn't save Spark's settings." }),
          ),
        );
      return json(summarySettings(updated));
    }),
  ),
  route(
    "GET",
    "/home",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
      return json(yield* (yield* SparkService).home);
    }),
  ),
  route(
    "GET",
    "/threads/:threadId",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
      const page = yield* (yield* SparkService).page(yield* threadIdParam, yield* beforeParam);
      return json(withAutoAnswers(page, yield* (yield* SparkInbox).autoAnswers));
    }),
  ),
  route(
    "POST",
    "/threads/:threadId/messages",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope, {
        requireJsonContentType: true,
      });
      const input = yield* body(SparkSendInput);
      if (input._tag === "None") {
        return badRequest("That message couldn't be read. Photos must be under 2 MB each.");
      }
      const { text, mentions, clientId } = input.value;
      const uploads = input.value.attachments ?? [];
      if (text.trim().length === 0 && uploads.length === 0) {
        return badRequest("A message needs text or a photo.");
      }
      const spark = yield* SparkService;
      const threadId = yield* threadIdParam;
      // A resend after a lost answer stores nothing new: the first copy is there.
      const resend = clientId !== undefined && (yield* spark.delivered(threadId, clientId));
      const attachments =
        resend || uploads.length === 0 ? [] : yield* storeSparkPhotos(threadId, uploads);
      const result = yield* spark.send(
        threadId,
        text.trim(),
        mentions ?? [],
        clientId,
        attachments,
      );
      return json(result);
    }),
  ),
  route(
    "GET",
    "/threads/:threadId/messages/:messageId/images/:index",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
      const params = yield* HttpRouter.params;
      const index = /^\d{1,2}$/u.test(params.index ?? "") ? Number(params.index) : -1;
      const notFound = HttpServerResponse.empty({ status: 404 });
      if (index < 0 || !params.messageId) return notFound;
      const path = yield* (yield* SparkService).messageImagePath(
        yield* threadIdParam,
        params.messageId,
        index,
      );
      if (Option.isNone(path)) return notFound;
      const configOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
      const pathOpts = Option.isSome(configOpt)
        ? { stateDir: configOpt.value.stateDir, baseDir: configOpt.value.baseDir }
        : undefined;
      const image = yield* readSparkImage(path.value, pathOpts);
      if (Option.isNone(image)) return notFound;
      return HttpServerResponse.uint8Array(image.value.bytes, {
        contentType: image.value.contentType,
        headers: {
          ...fileViewResponseHeaders(image.value.contentType),
          // The file can be rewritten under the same name; the phone keeps its own copy.
          "cache-control": "private, no-cache",
        },
      });
    }),
  ),
  route(
    "GET",
    "/threads/:threadId/messages/:messageId/files/:index",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      const index = /^\d{1,2}$/u.test(params.index ?? "") ? Number(params.index) : -1;
      const notFound = HttpServerResponse.empty({ status: 404 });
      if (index < 0 || !params.messageId) return notFound;
      const path = yield* (yield* SparkService).messageFilePath(
        yield* threadIdParam,
        params.messageId,
        index,
      );
      if (Option.isNone(path)) return notFound;
      const configOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
      const pathOpts = Option.isSome(configOpt)
        ? { stateDir: configOpt.value.stateDir, baseDir: configOpt.value.baseDir }
        : undefined;
      const file = yield* resolveSparkPdfFile(path.value, pathOpts);
      if (Option.isNone(file)) return notFound;
      const baseHeaders = {
        ...fileViewResponseHeaders(file.value.contentType),
        "cache-control": "private, no-cache",
        "Accept-Ranges": "bytes",
      };
      const range = resolveByteRange(request.headers.range, file.value.size);
      if (range === "unsatisfiable") {
        return HttpServerResponse.text("Range Not Satisfiable", {
          status: 416,
          headers: { ...baseHeaders, "Content-Range": `bytes */${file.value.size}` },
        });
      }
      const options = range
        ? {
            status: 206,
            headers: {
              ...baseHeaders,
              "Content-Range": `bytes ${range.offset}-${range.offset + range.bytesToRead - 1}/${file.value.size}`,
            },
            offset: range.offset,
            bytesToRead: range.bytesToRead,
          }
        : { status: 200, headers: baseHeaders };
      return yield* HttpServerResponse.file(file.value.canonicalPath, options).pipe(
        Effect.map((response) =>
          HttpServerResponse.setHeader(response, "content-type", file.value.contentType),
        ),
        Effect.orElseSucceed(() => notFound),
      );
    }),
  ),
  route(
    "GET",
    "/threads/:threadId/messages/:messageId/links/:index/preview",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
      const params = yield* HttpRouter.params;
      const index = /^\d{1,2}$/u.test(params.index ?? "") ? Number(params.index) : -1;
      const notFound = HttpServerResponse.empty({ status: 404 });
      if (index < 0 || !params.messageId) return notFound;
      const url = yield* (yield* SparkService).messageLinkUrl(
        yield* threadIdParam,
        params.messageId,
        index,
      );
      if (Option.isNone(url)) return notFound;
      const preview = yield* getLinkPreview(url.value);
      return HttpServerResponse.jsonUnsafe(preview, {
        headers: { "cache-control": "private, max-age=1800" },
      });
    }),
  ),
  route(
    "GET",
    "/threads/:threadId/messages/:messageId/links/:index/image",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
      const params = yield* HttpRouter.params;
      const index = /^\d{1,2}$/u.test(params.index ?? "") ? Number(params.index) : -1;
      const notFound = HttpServerResponse.empty({ status: 404 });
      if (index < 0 || !params.messageId) return notFound;
      const url = yield* (yield* SparkService).messageLinkUrl(
        yield* threadIdParam,
        params.messageId,
        index,
      );
      if (Option.isNone(url)) return notFound;
      const image = yield* getLinkPreviewImage(url.value);
      if (image === null) return notFound;
      return HttpServerResponse.uint8Array(image.bytes, {
        contentType: image.contentType,
        headers: {
          ...fileViewResponseHeaders(image.contentType),
          "Cache-Control": "private, max-age=1800",
        },
      });
    }),
  ),
  route(
    "POST",
    "/threads/:threadId/respond",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope, {
        requireJsonContentType: true,
      });
      const input = yield* body(SparkRespondInput);
      if (input._tag === "None") return badRequest("That answer isn't complete.");
      yield* (yield* SparkService).respond(yield* threadIdParam, input.value);
      return HttpServerResponse.empty({ status: 204 });
    }),
  ),
  route(
    "GET",
    "/inbox",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
      return json(yield* (yield* SparkInbox).inbox);
    }),
  ),
  route(
    "POST",
    "/threads/:threadId/hold",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope, {
        requireJsonContentType: true,
      });
      const input = yield* body(SparkHoldInput);
      if (input._tag === "None") return badRequest("That hold isn't complete.");
      yield* (yield* SparkInbox).hold(yield* threadIdParam, input.value);
      return HttpServerResponse.empty({ status: 204 });
    }),
  ),
  route(
    "POST",
    "/threads/:threadId/stop",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope, {
        rejectSimpleContentTypes: true,
      });
      yield* (yield* SparkService).stop(yield* threadIdParam);
      return HttpServerResponse.empty({ status: 204 });
    }),
  ),
  route(
    "GET",
    "/team",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
      return json(yield* (yield* SparkService).team(yield* beforeParam));
    }),
  ),
  route(
    "POST",
    "/team",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope, {
        requireJsonContentType: true,
      });
      const input = yield* body(SparkTeamPostInput);
      if (input._tag === "None") return badRequest("Mention at least one agent with @.");
      return json(
        yield* (yield* SparkService).postToTeam(
          input.value.text,
          input.value.mentions,
          input.value.clientId,
        ),
      );
    }),
  ),
  route(
    "GET",
    "/stream",
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      // Subscribe before authenticating so revoking the phone during handshake
      // or stream setup still closes the feed immediately.
      const revocationScope = yield* Scope.make();
      const closeRevocationScope = Scope.close(revocationScope, Exit.void);
      return yield* Effect.gen(function* () {
        const sessionChanges = yield* Scope.provide(sessions.subscribeChanges, revocationScope);
        const session = yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
        // Revoking the phone ends the feed it has open, not only its next request.
        const revoked = Stream.fromSubscription(sessionChanges).pipe(
          Stream.filter(
            (change) => change.type === "clientRemoved" && change.sessionId === session.sessionId,
          ),
          Stream.runHead,
        );
        const events = yield* sparkStream;
        return HttpServerResponse.stream(
          events.pipe(
            Stream.interruptWhen(revoked),
            Stream.map((event) => encoder.encode(`${JSON.stringify(event)}\n`)),
            // Keeps proxies and the phone's idle timer from closing a quiet feed.
            Stream.merge(Stream.tick("15 seconds").pipe(Stream.map(() => encoder.encode("\n"))), {
              haltStrategy: "left",
            }),
            Stream.ensuring(closeRevocationScope),
          ),
          {
            contentType: "application/x-ndjson",
            headers: { "cache-control": "no-store", "x-accel-buffering": "no" },
          },
        );
      }).pipe(Effect.onExit((exit) => (Exit.isFailure(exit) ? closeRevocationScope : Effect.void)));
    }),
  ),
  route(
    "POST",
    "/device",
    Effect.gen(function* () {
      if (yield* isRelayedSparkRequest) return relayForbiddenResponse();
      const session = yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope, {
        requireJsonContentType: true,
      });
      const input = yield* body(SparkDeviceRegisterInput);
      if (input._tag === "None") return badRequest("This phone sent an unreadable registration.");
      return json(yield* (yield* SparkPush).register(session.sessionId, input.value));
    }),
  ),
  route(
    "POST",
    "/device/remove",
    Effect.gen(function* () {
      if (yield* isRelayedSparkRequest) return relayForbiddenResponse();
      const session = yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope, {
        requireJsonContentType: true,
      });
      yield* (yield* SparkPush).unregister(session.sessionId);
      return HttpServerResponse.empty({ status: 204 });
    }),
  ),
  route(
    "POST",
    "/sign-out",
    Effect.gen(function* () {
      if (yield* isRelayedSparkRequest) return relayForbiddenResponse();
      const session = yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope, {
        requireJsonContentType: true,
      });
      yield* (yield* SparkPush).unregister(session.sessionId);
      yield* (yield* SparkService).signOut(session.sessionId);
      return HttpServerResponse.empty({ status: 204 });
    }),
  ),
  route(
    "POST",
    "/calls",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthVmOperateScope, {
        requireJsonContentType: true,
      });
      const input = yield* body(Schema.Struct({ ...PlaceCallInput.fields, ...DeviceLabel.fields }));
      if (input._tag === "None") return badRequest("Pick an agent to call.");
      const label = input.value.label?.trim();
      const call = yield* (yield* SparkService).placeCall(
        input.value.vmAgentId,
        label === undefined || label.length === 0 ? "Spark" : label.slice(0, 120),
      );
      return json(call);
    }),
  ),
  route(
    "POST",
    "/calls/decline",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthVmOperateScope, {
        requireJsonContentType: true,
      });
      const input = yield* body(CallRef);
      if (input._tag === "None") return badRequest("Which call?");
      yield* (yield* SparkService).declineCall(input.value.callId);
      return HttpServerResponse.empty({ status: 204 });
    }),
  ),
  route(
    "POST",
    "/calls/reply",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthVmOperateScope, {
        requireJsonContentType: true,
      });
      const input = yield* body(AgentCallReplyInput);
      if (input._tag === "None") return badRequest("Write a reply.");
      return yield* replyToAgentCall(input.value).pipe(
        Effect.as(HttpServerResponse.empty({ status: 204 })),
        Effect.catchTag("AgentCallError", (error) =>
          Effect.succeed(HttpServerResponse.jsonUnsafe({ message: error.detail }, { status: 409 })),
        ),
      );
    }),
  ),
  route(
    "POST",
    "/calls/end",
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthVmOperateScope, {
        requireJsonContentType: true,
      });
      const input = yield* body(CallRef);
      if (input._tag === "None") return badRequest("Which call?");
      yield* (yield* SparkService).endCall(input.value.callId);
      return HttpServerResponse.empty({ status: 204 });
    }),
  ),
  route(
    "POST",
    "/web-session",
    Effect.gen(function* () {
      if (yield* isRelayedSparkRequest) return relayForbiddenResponse();
      const session = yield* authenticateRawRouteWithScope(AuthVmOperateScope, {
        requireJsonContentType: true,
      });
      return json(
        yield* (yield* SparkService).webSession({
          sessionId: session.sessionId,
          subject: session.subject,
          scopes: session.scopes,
        }),
      );
    }),
  ),
);
