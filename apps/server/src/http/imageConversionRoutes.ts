import {
  AuthOrchestrationOperateScope,
  IMAGE_CONVERT_MAX_INPUT_BYTES,
  IMAGE_CONVERT_ROUTE_PATH,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import {
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/unstable/http";

import { mediaTypeOfContentType } from "../httpSecurity.ts";
import {
  isHeicFilename,
  isHeicImageBytes,
  isHeicImageMimeType,
  ModelImageConversionError,
  prepareModelCompatibleImage,
} from "../modelImageCompatibility.ts";
import { authenticateRawRouteWithScope } from "./auth.ts";
import { isMaxBodySizeExceededError } from "./corsAndCompression.ts";

const IMAGE_CONVERT_CONCURRENCY = 3;
const IMAGE_CONVERT_DEFAULT_MAX_DIMENSION = 1568;
const IMAGE_CONVERT_MIN_DIMENSION = 64;
const IMAGE_CONVERT_MAX_DIMENSION = 4096;

type BoundedBytesError = "too_large" | "invalid";

function readWebRequestBoundedBytes(
  webRequest: Request,
  maxBytes: number,
): Effect.Effect<Uint8Array, BoundedBytesError> {
  if (!webRequest.body) {
    return Effect.succeed(new Uint8Array(0));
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
      return merged;
    },
    catch: (error): BoundedBytesError =>
      error instanceof Error && error.message.includes("maxBytes exceeded")
        ? "too_large"
        : "invalid",
  });
}

const readBoundedBytes = Effect.fn("ImageConversion.readBoundedBytes")(function* (
  request: HttpServerRequest.HttpServerRequest,
  maxBytes: number,
): Effect.fn.Return<Uint8Array, BoundedBytesError> {
  const declaredLength = request.headers["content-length"];
  if (declaredLength !== undefined) {
    const declaredBytes = Number(declaredLength);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      return yield* Effect.fail("too_large" as const);
    }
  }
  if (typeof Request !== "undefined" && request.source instanceof Request) {
    return yield* readWebRequestBoundedBytes(request.source, maxBytes);
  }
  const buffer = yield* request.arrayBuffer.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, FileSystem.Size(maxBytes)),
    Effect.mapError(
      (error): BoundedBytesError => (isMaxBodySizeExceededError(error) ? "too_large" : "invalid"),
    ),
  );
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength > maxBytes) {
    return yield* Effect.fail("too_large" as const);
  }
  return bytes;
});

function sanitizeImageName(raw: string | null): string {
  const cleaned = (raw ?? "")
    .replaceAll("\0", "_")
    .replace(/[\r\n/\\]/g, "_")
    .trim()
    .slice(0, 180);
  return cleaned.length > 0 ? cleaned : "image.heic";
}

function parseMaxDimension(raw: string | null): number {
  if (!raw) return IMAGE_CONVERT_DEFAULT_MAX_DIMENSION;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return IMAGE_CONVERT_DEFAULT_MAX_DIMENSION;
  return Math.min(
    IMAGE_CONVERT_MAX_DIMENSION,
    Math.max(IMAGE_CONVERT_MIN_DIMENSION, Math.floor(parsed)),
  );
}

/**
 * Converts client-supplied HEIC/HEIF image bytes into a browser- and
 * model-compatible JPEG for composer preview thumbnails and send preparation.
 */
export const imageConversionRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const permits = yield* Semaphore.make(IMAGE_CONVERT_CONCURRENCY);

    return HttpRouter.add(
      "POST",
      IMAGE_CONVERT_ROUTE_PATH,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope, {
          rejectSimpleContentTypes: true,
        });

        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = HttpServerRequest.toURL(request);
        const searchParams = Option.isSome(url) ? url.value.searchParams : null;
        const name = sanitizeImageName(searchParams?.get("name") ?? null);
        const maxDimension = parseMaxDimension(searchParams?.get("maxDimension") ?? null);
        const contentType = mediaTypeOfContentType(request.headers["content-type"]);

        const bytesResult = yield* Effect.result(
          readBoundedBytes(request, IMAGE_CONVERT_MAX_INPUT_BYTES),
        );
        if (bytesResult._tag === "Failure") {
          return bytesResult.failure === "too_large"
            ? HttpServerResponse.text("Image exceeds the 25 MiB conversion limit.", { status: 413 })
            : HttpServerResponse.text("Could not read image upload body.", { status: 400 });
        }

        const bytes = bytesResult.success;
        if (bytes.byteLength === 0) {
          return HttpServerResponse.text("Image attachment is empty.", { status: 400 });
        }

        const isHeicInput =
          isHeicImageMimeType(contentType) ||
          ((contentType === "" || contentType === "application/octet-stream") &&
            (isHeicFilename(name) || isHeicImageBytes(bytes)));

        if (!isHeicInput) {
          return HttpServerResponse.text("Only HEIC/HEIF image conversion is supported.", {
            status: 415,
          });
        }

        // Verify actual HEIC/HEIF ISO BMFF container magic bytes before
        // queuing conversion or invoking native OS parsers (`sips`).
        if (!isHeicImageBytes(bytes)) {
          return HttpServerResponse.text(`Image '${name}' could not be read or decoded.`, {
            status: 422,
            headers: {
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
            },
          });
        }

        const resolvedMimeType = isHeicImageMimeType(contentType)
          ? contentType
          : name.toLowerCase().endsWith(".heif")
            ? "image/heif"
            : "image/heic";

        const converted = yield* permits
          .withPermits(1)(
            Effect.tryPromise({
              try: () =>
                prepareModelCompatibleImage({
                  bytes,
                  mimeType: resolvedMimeType,
                  name,
                  maxOutputBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
                  maxDimension,
                }),
              catch: (cause): "oversized" | "unreadable" =>
                cause instanceof ModelImageConversionError && cause.message.includes("exceeds ")
                  ? "oversized"
                  : "unreadable",
            }),
          )
          .pipe(Effect.result);

        if (converted._tag === "Failure") {
          const isOversized = converted.failure === "oversized";
          return HttpServerResponse.text(
            isOversized
              ? `Image '${name}' could not be compressed below 2 MiB.`
              : `Image '${name}' could not be read or decoded.`,
            {
              status: isOversized ? 413 : 422,
              headers: {
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
              },
            },
          );
        }

        return HttpServerResponse.uint8Array(converted.success.bytes, {
          status: 200,
          contentType: converted.success.mimeType,
          headers: {
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }).pipe(
        Effect.catchTags({
          EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
          EnvironmentInternalError: HttpServerRespondable.toResponse,
          EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
          HttpRequestSecurityError: HttpServerRespondable.toResponse,
        }),
      ),
    );
  }),
);
