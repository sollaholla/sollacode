import type { AssetResource } from "@t3tools/contracts";
import {
  AssetPreviewFileTooLargeError,
  AssetPreviewMimeTypeValidationError,
  AssetSigningKeyLoadError,
  AssetWorkspaceAssetInspectionError,
} from "@t3tools/contracts";
import {
  WORKSPACE_AUDIO_PREVIEW_EXTENSIONS,
  WORKSPACE_BROWSER_PREVIEW_EXTENSIONS,
  WORKSPACE_IMAGE_PREVIEW_EXTENSIONS,
  WORKSPACE_MODEL_PREVIEW_EXTENSIONS,
  WORKSPACE_VIDEO_PREVIEW_EXTENSIONS,
} from "@t3tools/shared/filePreview";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  base64UrlDecodeUtf8,
  base64UrlEncode,
  signPayload,
  timingSafeEqualBase64Url,
} from "../auth/utils.ts";
import {
  isForbiddenWorkspaceRootPath,
  isHardDeniedSensitiveHostPath,
  isPathWithinCanonicalRoot,
  isUncPath,
} from "../fileView.ts";
import { hasGitMetadataSegment } from "../pathSecurity.ts";
import { resolveCanonicalSensitiveHostOptions } from "../sensitiveHostOptions.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

export const ASSET_ROUTE_PREFIX = "/api/assets";

export const SIGNING_SECRET_NAME = "asset-access-signing-key";
export const ASSET_TOKEN_TTL_MS = 60 * 60 * 1000;
/**
 * Long enough to leave an artifact open. A page keeps the link it loaded with,
 * so a video's next byte range needs it to still work, and a revision never
 * changes, so the link has nothing to go stale against.
 */
export const ARTIFACT_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
// A link to an arbitrary host file works for whoever holds it, so it outlives the
// tap by minutes. It stays longer than the client's five-minute reuse of a result.
export const THREAD_FILE_TOKEN_TTL_MS = 15 * 60 * 1000;
export const PROJECT_FAVICON_TOKEN_BUCKET_MS = 30 * 60 * 1000;
export const PROJECT_FAVICON_VERSION_PREFIX = "v";

export const PREVIEW_ASSET_EXTENSIONS = new Set([
  ...WORKSPACE_BROWSER_PREVIEW_EXTENSIONS,
  ...WORKSPACE_IMAGE_PREVIEW_EXTENSIONS,
  ...WORKSPACE_VIDEO_PREVIEW_EXTENSIONS,
  ...WORKSPACE_AUDIO_PREVIEW_EXTENSIONS,
  ...WORKSPACE_MODEL_PREVIEW_EXTENSIONS,
  ".css",
  ".js",
  ".mjs",
  ".otf",
  ".ttf",
  ".woff",
  ".woff2",
]);

export const ARTIFACT_ASSET_EXTENSIONS = new Set([
  ...PREVIEW_ASSET_EXTENSIONS,
  ".avif",
  ".gif",
  ".htm",
  ".html",
  ".ico",
  ".jpeg",
  ".jpg",
  ".json",
  ".md",
  ".pdf",
  ".png",
  ".svg",
  ".txt",
  ".webp",
]);

export const WORKSPACE_RASTER_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
export const WORKSPACE_RASTER_IMAGE_EXTENSIONS = new Set([
  ".avif",
  ".gif",
  ".ico",
  ".jpeg",
  ".jpg",
  ".png",
  ".webp",
]);

const WORKSPACE_RASTER_SNIFF_BYTES = 64;

export type WorkspaceRasterMimeType =
  | "image/avif"
  | "image/gif"
  | "image/jpeg"
  | "image/png"
  | "image/vnd.microsoft.icon"
  | "image/webp";

function startsWithBytes(bytes: Uint8Array, signature: ReadonlyArray<number>, offset = 0): boolean {
  return signature.every((value, index) => bytes[offset + index] === value);
}

const TEXTUAL_CONTENT_TYPE_PATTERN =
  /^\s*(?:text\/|application\/(?:json|xml|javascript|ecmascript)|image\/svg\+xml)/i;

/**
 * Artifact publishes are declared UTF-8, but manifests record bare media
 * types ("text/markdown"). Browsers default charset-less text responses to
 * windows-1252, turning em dashes and curly quotes into mojibake, so declare
 * the charset on every textual artifact response.
 */
export function ensureUtf8Charset(contentType: string): string {
  if (contentType.toLowerCase().includes("charset=")) return contentType;
  return TEXTUAL_CONTENT_TYPE_PATTERN.test(contentType)
    ? `${contentType}; charset=utf-8`
    : contentType;
}

export function detectWorkspaceRasterMimeType(bytes: Uint8Array): WorkspaceRasterMimeType | null {
  if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) {
    return "image/jpeg";
  }
  if (
    startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
    startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  ) {
    return "image/gif";
  }
  if (
    startsWithBytes(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    startsWithBytes(bytes, [0x57, 0x45, 0x42, 0x50], 8)
  ) {
    return "image/webp";
  }
  if (startsWithBytes(bytes, [0x00, 0x00, 0x01, 0x00])) {
    return "image/vnd.microsoft.icon";
  }
  if (
    startsWithBytes(bytes, [0x66, 0x74, 0x79, 0x70], 4) &&
    (startsWithBytes(bytes, [0x61, 0x76, 0x69, 0x66], 8) ||
      startsWithBytes(bytes, [0x61, 0x76, 0x69, 0x73], 8))
  ) {
    return "image/avif";
  }
  return null;
}

/**
 * A workspace file is served as a raster when its BYTES carry a raster
 * signature. The extension gate above keeps the URL an image URL and the
 * signature gate keeps arbitrary bytes (HTML, SVG, scripts) from ever being
 * served under one; requiring the two to agree served neither purpose and hid
 * every misnamed screenshot instead (2026-09-17: `sips --out shot.jpg` keeps
 * the PNG format, so the Open World agent's whole roadshots/ set rendered as
 * "Image preview unavailable"). The response carries the sniffed type so the
 * browser decodes the real format rather than the name's.
 */
export type WorkspaceRasterValidity =
  | { readonly valid: true; readonly contentType?: WorkspaceRasterMimeType }
  | { readonly valid: false };

const AssetClaimsSchema = Schema.Union([
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("workspace-file"),
    workspaceRoot: Schema.String,
    baseRelativePath: Schema.String,
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("workspace-file-exact"),
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("external-image-exact"),
    canonicalFile: Schema.String,
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("thread-file-exact"),
    canonicalFile: Schema.String,
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("thread-dir-tree"),
    canonicalDir: Schema.String,
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("attachment"),
    attachmentId: Schema.String,
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("project-favicon"),
    workspaceRoot: Schema.String,
    relativePath: Schema.NullOr(Schema.String),
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("artifact-revision"),
    artifactId: Schema.String,
    revision: Schema.Int,
    baseRelativePath: Schema.String,
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("artifact-icon"),
    artifactId: Schema.String,
    revision: Schema.Int,
    expiresAt: Schema.Number,
  }),
]);
export type AssetClaims = typeof AssetClaimsSchema.Type;
export type ArtifactAssetResource = Extract<
  AssetResource,
  { readonly _tag: "artifact-revision" | "artifact-icon" }
>;

const AssetClaimsJson = Schema.fromJsonString(AssetClaimsSchema);
const decodeAssetClaims = Schema.decodeUnknownOption(AssetClaimsJson);
const encodeAssetClaims = Schema.encodeSync(AssetClaimsJson);

export type ResolvedAsset =
  | {
      readonly kind: "directory";
      readonly path: string;
      readonly rootPath: string;
      readonly tokenPrefix: string;
      readonly fileViewer: true;
    }
  | {
      readonly kind: "file";
      readonly path: string;
      readonly artifact?: boolean;
      readonly contentType?: string;
      /** Any file a chat names: served under the file viewer's rules, never as a document. */
      readonly fileViewer?: boolean;
      /**
       * The link names this exact content (a project favicon's link carries a
       * hash of the file), so the browser may keep it for the link's lifetime.
       */
      readonly revisioned?: boolean;
      /**
       * The content never changes under this link (a chat attachment's id
       * names one stored file), so it may be cached like a revisioned one.
       */
      readonly immutable?: boolean;
    }
  | {
      readonly kind: "bytes";
      readonly bytes: Uint8Array;
      readonly contentType: string;
      readonly immutable?: boolean;
    };

function decodeClaims(encodedPayload: string): AssetClaims | null {
  try {
    return Option.getOrNull(decodeAssetClaims(base64UrlDecodeUtf8(encodedPayload)));
  } catch {
    return null;
  }
}

export function decodeRelativePath(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export const optionOnNotFound = <A, R>(
  effect: Effect.Effect<A, PlatformError.PlatformError, R>,
): Effect.Effect<Option.Option<A>, PlatformError.PlatformError, R> =>
  effect.pipe(
    Effect.map(Option.some),
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed(Option.none<A>()) : Effect.fail(error),
    }),
  );

export const resolveCanonicalWorkspaceFile = Effect.fn("AssetAccess.resolveCanonicalWorkspaceFile")(
  function* (input: {
    readonly workspaceRoot: string;
    readonly relativePath: string;
    readonly allowServerOwnedRoot?: boolean;
  }) {
    if (
      isUncPath(input.workspaceRoot) ||
      isUncPath(input.relativePath) ||
      hasGitMetadataSegment(input.workspaceRoot)
    ) {
      return null;
    }
    const fileSystem = yield* FileSystem.FileSystem;
    const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
    const resolved = yield* workspacePaths.resolveRelativePathWithinRoot(input).pipe(
      Effect.map(Option.some),
      Effect.catchTags({
        WorkspacePathOutsideRootError: () => Effect.succeed(Option.none()),
      }),
    );
    if (Option.isNone(resolved)) return null;

    const [canonicalRoot, canonicalFile] = yield* Effect.all([
      optionOnNotFound(fileSystem.realPath(input.workspaceRoot)),
      optionOnNotFound(fileSystem.realPath(resolved.value.absolutePath)),
    ]);
    if (
      Option.isNone(canonicalRoot) ||
      Option.isNone(canonicalFile) ||
      isUncPath(canonicalRoot.value) ||
      isUncPath(canonicalFile.value)
    ) {
      return null;
    }

    const path = yield* Path.Path;
    const relative = path.relative(canonicalRoot.value, canonicalFile.value);
    if (
      relative === "" ||
      !isPathWithinCanonicalRoot(canonicalFile.value, canonicalRoot.value) ||
      hasGitMetadataSegment(canonicalRoot.value) ||
      hasGitMetadataSegment(canonicalFile.value) ||
      hasGitMetadataSegment(input.relativePath) ||
      hasGitMetadataSegment(relative)
    ) {
      return null;
    }

    if (input.allowServerOwnedRoot !== true) {
      const sensitiveOptions = yield* resolveSensitiveHostOptions();
      if (
        isForbiddenWorkspaceRootPath(canonicalRoot.value, sensitiveOptions) ||
        isHardDeniedSensitiveHostPath(canonicalFile.value, sensitiveOptions)
      ) {
        return null;
      }
    }

    const info = yield* optionOnNotFound(fileSystem.stat(canonicalFile.value));
    return Option.isSome(info) && info.value.type === "File" ? canonicalFile.value : null;
  },
);

export const resolveCanonicalWorkspaceFileForRequest = (input: {
  readonly workspaceRoot: string;
  readonly relativePath: string;
  readonly allowServerOwnedRoot?: boolean;
}) =>
  resolveCanonicalWorkspaceFile(input).pipe(
    Effect.tapError((cause) =>
      Effect.logError("Failed to resolve canonical asset path.", {
        workspaceRoot: input.workspaceRoot,
        relativePath: input.relativePath,
        cause,
      }),
    ),
    Effect.orElseSucceed(() => null),
  );

const readFilePrefix = Effect.fn("AssetAccess.readFilePrefix")(function* (
  filePath: string,
  maxBytes: number,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fileSystem.open(filePath, { flag: "r" });
      const chunk = yield* file.readAlloc(maxBytes);
      return Option.isNone(chunk) ? new Uint8Array(0) : chunk.value;
    }),
  );
});

export const resolveSensitiveHostOptions = () => resolveCanonicalSensitiveHostOptions();

export const validateWorkspaceRasterImage = Effect.fn("AssetAccess.validateWorkspaceRasterImage")(
  function* (input: {
    readonly resource: AssetResource;
    readonly canonicalFile: string;
    readonly extension: string;
  }) {
    if (!WORKSPACE_RASTER_IMAGE_EXTENSIONS.has(input.extension)) return;
    const fileSystem = yield* FileSystem.FileSystem;
    const info = yield* fileSystem.stat(input.canonicalFile).pipe(
      Effect.mapError(
        (cause) =>
          new AssetWorkspaceAssetInspectionError({
            resource: input.resource,
            cause,
          }),
      ),
    );
    if (info.size > WORKSPACE_RASTER_IMAGE_MAX_BYTES) {
      return yield* new AssetPreviewFileTooLargeError({
        resource: input.resource,
        byteLength: Number(info.size),
        maxByteLength: WORKSPACE_RASTER_IMAGE_MAX_BYTES,
      });
    }
    const bytes = yield* readFilePrefix(input.canonicalFile, WORKSPACE_RASTER_SNIFF_BYTES).pipe(
      Effect.mapError(
        (cause) =>
          new AssetWorkspaceAssetInspectionError({
            resource: input.resource,
            cause,
          }),
      ),
    );
    if (detectWorkspaceRasterMimeType(bytes) === null) {
      return yield* new AssetPreviewMimeTypeValidationError({
        resource: input.resource,
      });
    }
  },
);

export const workspaceRasterImageValidity = Effect.fn("AssetAccess.workspaceRasterImageValidity")(
  function* (
    canonicalFile: string,
    extension: string,
    options?: { readonly requireRaster?: boolean },
  ) {
    if (!WORKSPACE_RASTER_IMAGE_EXTENSIONS.has(extension)) {
      return { valid: options?.requireRaster !== true };
    }
    const fileSystem = yield* FileSystem.FileSystem;
    const info = yield* optionOnNotFound(fileSystem.stat(canonicalFile));
    if (Option.isNone(info) || info.value.size > WORKSPACE_RASTER_IMAGE_MAX_BYTES) {
      return { valid: false };
    }
    const bytes = yield* readFilePrefix(canonicalFile, WORKSPACE_RASTER_SNIFF_BYTES);
    const mimeType = detectWorkspaceRasterMimeType(bytes);
    return mimeType === null ? { valid: false } : { valid: true, contentType: mimeType };
  },
);

export const signAssetClaims = Effect.fn("AssetAccess.signAssetClaims")(function* (input: {
  readonly resource: AssetResource;
  readonly claims: AssetClaims;
  readonly fileName: string;
  readonly expiresAt: number;
}) {
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const signingSecret = yield* secretStore.getOrCreateRandom(SIGNING_SECRET_NAME, 32).pipe(
    Effect.mapError(
      (cause) =>
        new AssetSigningKeyLoadError({
          resource: input.resource,
          cause,
        }),
    ),
  );
  const encodedPayload = base64UrlEncode(encodeAssetClaims(input.claims));
  const token = `${encodedPayload}.${signPayload(encodedPayload, signingSecret)}`;
  const encodedFilePath = input.fileName
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return {
    relativeUrl: `${ASSET_ROUTE_PREFIX}/${token}/${encodedFilePath}`,
    expiresAt: input.expiresAt,
  };
});

export const verifyAssetToken = Effect.fn("AssetAccess.verifyAssetToken")(function* (
  token: string,
) {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encodedPayload, signature] = parts;
  if (!encodedPayload || !signature) return null;

  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const signingSecret = yield* secretStore.getOrCreateRandom(SIGNING_SECRET_NAME, 32).pipe(
    Effect.tapError((cause) => Effect.logError("Failed to load the asset signing key.", { cause })),
    Effect.orElseSucceed(() => null),
  );
  if (!signingSecret) return null;
  if (!timingSafeEqualBase64Url(signature, signPayload(encodedPayload, signingSecret))) return null;

  const claims = decodeClaims(encodedPayload);
  if (!claims || claims.expiresAt <= (yield* Clock.currentTimeMillis)) return null;
  return claims;
});
