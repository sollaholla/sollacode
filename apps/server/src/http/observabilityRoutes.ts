import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentHttpApi,
  WEB_PAGE_LIFECYCLE_MAX_BODY_BYTES,
  WEB_PAGE_LIFECYCLE_PATH,
  WebPageLifecycleReport,
} from "@t3tools/contracts";
import { decodeOtlpTraceRecords } from "@t3tools/shared/observability";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  HttpBody,
  HttpClient,
  HttpClientResponse,
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/unstable/http";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import { OtlpTracer } from "effect/unstable/observability";

import { annotateEnvironmentRequest } from "../auth/http.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as BrowserTraceCollector from "../observability/BrowserTraceCollector.ts";
import { authenticateRawRouteWithScope, readBoundedJson, readBoundedText } from "./auth.ts";

const OTLP_TRACES_PROXY_PATH = "/api/observability/v1/traces";
const OTLP_TRACES_MAX_BODY_BYTES = 4 * 1024 * 1024;
const OTLP_TRACES_UPSTREAM_TIMEOUT = Duration.seconds(5);

const OtlpTracePayloadSchema = Schema.Struct({
  resourceSpans: Schema.Array(Schema.Unknown),
});
const decodeOtlpTraceJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(OtlpTracePayloadSchema),
);

export const serverEnvironmentHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "metadata",
  Effect.fnUntraced(function* (handlers) {
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    return handlers.handle(
      "descriptor",
      Effect.fn("environment.metadata.descriptor")(function* (args) {
        yield* annotateEnvironmentRequest(args.endpoint.name);
        return yield* serverEnvironment.getDescriptor;
      }),
    );
  }),
);

class DecodeOtlpTraceRecordsError extends Data.TaggedError("DecodeOtlpTraceRecordsError")<{
  readonly cause: unknown;
}> {}

export const otlpTracesProxyRouteLayer = HttpRouter.add(
  "POST",
  OTLP_TRACES_PROXY_PATH,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope, {
      requireJsonContentType: true,
    });
    const request = yield* HttpServerRequest.HttpServerRequest;
    const config = yield* ServerConfig.ServerConfig;
    const otlpTracesUrl = config.otlpTracesUrl;
    const browserTraceCollector = yield* BrowserTraceCollector.BrowserTraceCollector;
    const httpClient = yield* HttpClient.HttpClient;
    const rawTextResult = yield* readBoundedText(request, OTLP_TRACES_MAX_BODY_BYTES).pipe(
      Effect.result,
    );
    if (Result.isFailure(rawTextResult)) {
      return rawTextResult.failure === "too_large"
        ? HttpServerResponse.text("Trace payload too large.", { status: 413 })
        : HttpServerResponse.text("Invalid OTLP trace payload.", { status: 400 });
    }
    const decodedPayload = decodeOtlpTraceJson(rawTextResult.success);
    if (Option.isNone(decodedPayload)) {
      return HttpServerResponse.text("Invalid OTLP trace payload.", { status: 400 });
    }
    const tracePayload = decodedPayload.value as OtlpTracer.TraceData;

    yield* Effect.try({
      try: () => decodeOtlpTraceRecords(tracePayload),
      catch: (cause) => new DecodeOtlpTraceRecordsError({ cause }),
    }).pipe(
      Effect.flatMap((records) => browserTraceCollector.record(records)),
      Effect.catch((cause) =>
        Effect.logWarning("Failed to decode browser OTLP traces", {
          cause,
          contentLength: request.headers["content-length"] ?? null,
          topLevelKeys:
            tracePayload !== null && typeof tracePayload === "object"
              ? Object.keys(tracePayload).slice(0, 16)
              : [],
        }),
      ),
    );

    if (otlpTracesUrl === undefined) {
      return HttpServerResponse.empty({ status: 204 });
    }

    return yield* httpClient
      .post(otlpTracesUrl, {
        body: HttpBody.jsonUnsafe(tracePayload),
      })
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.as(HttpServerResponse.empty({ status: 204 })),
        Effect.timeoutOption(OTLP_TRACES_UPSTREAM_TIMEOUT),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.logWarning("Timed out exporting browser OTLP traces", {
                otlpTracesUrl,
              }).pipe(
                Effect.as(HttpServerResponse.text("Trace export timed out.", { status: 504 })),
              ),
            onSome: Effect.succeed,
          }),
        ),
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to export browser OTLP traces", {
            cause,
            otlpTracesUrl,
          }),
        ),
        Effect.orElseSucceed(() =>
          HttpServerResponse.text("Trace export failed.", { status: 502 }),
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

const encodeWebPageLifecycleReport = Schema.encodeSync(
  Schema.fromJsonString(WebPageLifecycleReport),
);

export const webPageLifecycleRouteLayer = HttpRouter.add(
  "POST",
  WEB_PAGE_LIFECYCLE_PATH,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope, {
      requireJsonContentType: true,
    });
    const request = yield* HttpServerRequest.HttpServerRequest;
    const parsed = yield* readBoundedJson(
      request,
      WebPageLifecycleReport,
      WEB_PAGE_LIFECYCLE_MAX_BODY_BYTES,
    ).pipe(
      Effect.match({
        onSuccess: (value) => ({ ok: true as const, value }),
        onFailure: (reason) => ({ ok: false as const, reason }),
      }),
    );
    if (!parsed.ok) {
      return HttpServerResponse.empty({ status: parsed.reason === "too_large" ? 413 : 400 });
    }

    yield* Effect.annotateCurrentSpan({
      "web.page_lifecycle": encodeWebPageLifecycleReport(parsed.value),
    });
    return HttpServerResponse.empty({ status: 204 });
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      HttpRequestSecurityError: HttpServerRespondable.toResponse,
    }),
  ),
);
