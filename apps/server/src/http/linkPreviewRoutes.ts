import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/unstable/http";

import { fileViewResponseHeaders } from "../fileView.ts";
import { getLinkPreview, getLinkPreviewImage } from "../linkPreview.ts";
import { authenticateRawRouteWithScope } from "./auth.ts";

export const LINK_PREVIEW_ROUTE_PATH = "/api/link-preview";
export const LINK_PREVIEW_IMAGE_ROUTE_PATH = "/api/link-preview/image";

/**
 * Authenticated, SSRF-guarded link preview metadata and hero-image endpoints
 * for Solla Code web/desktop/mobile clients.
 */
export function linkPreviewImageResponseHeaders(contentType: string): Record<string, string> {
  return {
    ...fileViewResponseHeaders(contentType),
    "Cache-Control": "private, max-age=1800",
  };
}

export const linkPreviewRouteLayer = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    LINK_PREVIEW_ROUTE_PATH,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const requestUrl = HttpServerRequest.toURL(request);
      const targetUrl = Option.isSome(requestUrl)
        ? (requestUrl.value.searchParams.get("url")?.trim() ?? "")
        : "";
      if (targetUrl.length === 0) {
        return HttpServerResponse.text("Missing url parameter", { status: 400 });
      }
      const preview = yield* getLinkPreview(targetUrl);
      return HttpServerResponse.jsonUnsafe(preview, {
        headers: {
          "cache-control": "private, max-age=1800",
        },
      });
    }).pipe(
      Effect.catchTags({
        EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
        EnvironmentInternalError: HttpServerRespondable.toResponse,
        EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      }),
    ),
  ),
  HttpRouter.add(
    "GET",
    LINK_PREVIEW_IMAGE_ROUTE_PATH,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const requestUrl = HttpServerRequest.toURL(request);
      const targetUrl = Option.isSome(requestUrl)
        ? (requestUrl.value.searchParams.get("url")?.trim() ?? "")
        : "";
      if (targetUrl.length === 0) {
        return HttpServerResponse.empty({ status: 400 });
      }
      const image = yield* getLinkPreviewImage(targetUrl);
      if (image === null) {
        return HttpServerResponse.empty({ status: 404 });
      }
      return HttpServerResponse.uint8Array(image.bytes, {
        contentType: image.contentType,
        headers: linkPreviewImageResponseHeaders(image.contentType),
      });
    }).pipe(
      Effect.catchTags({
        EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
        EnvironmentInternalError: HttpServerRespondable.toResponse,
        EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      }),
    ),
  ),
);
