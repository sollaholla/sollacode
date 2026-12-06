// @effect-diagnostics nodeBuiltinImport:off
import * as NodeOS from "node:os";
import type { AssetResource } from "@t3tools/contracts";
import {
  AssetAttachmentNotFoundError,
  AssetPreviewFileTooLargeError,
  AssetPreviewMimeTypeValidationError,
  AssetPreviewTypeValidationError,
  AssetProjectFaviconInspectionError,
  AssetProjectFaviconNotFoundError,
  AssetProjectFaviconResolutionError,
  AssetSigningKeyLoadError,
  AssetThreadFileRefusedError,
  AssetWorkspaceAssetInspectionError,
  AssetWorkspaceAssetNotFoundError,
  AssetWorkspaceContextNotFoundError,
  AssetWorkspacePathValidationError,
  AssetWorkspaceResolutionError,
  AssetWorkspaceRootNormalizationError,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts";
import {
  isWorkspaceAudioPreviewPath,
  workspaceAudioMimeType,
  WORKSPACE_AUDIO_PREVIEW_EXTENSIONS,
  isWorkspaceImagePreviewPath,
  isWorkspaceModelPreviewPath,
  workspaceModelMimeType,
  WORKSPACE_MODEL_PREVIEW_EXTENSIONS,
  isWorkspacePreviewEntryPath,
  isWorkspaceVideoPreviewPath,
  workspaceVideoMimeType,
  WORKSPACE_BROWSER_PREVIEW_EXTENSIONS,
  WORKSPACE_IMAGE_PREVIEW_EXTENSIONS,
  WORKSPACE_VIDEO_PREVIEW_EXTENSIONS,
} from "@t3tools/shared/filePreview";
import { normalizeEmbeddedWindowsAbsolutePath } from "@t3tools/shared/path";
import { PROJECT_FAVICON_FALLBACK_MARKER } from "@t3tools/shared/projectFavicon";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Encoding from "effect/Encoding";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import {
  base64UrlDecodeUtf8,
  base64UrlEncode,
  signPayload,
  timingSafeEqualBase64Url,
} from "../auth/utils.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { resolveAttachmentPathByIdEffect } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { isHardDeniedSensitiveHostPath } from "../fileView.ts";
import { prepareModelCompatibleImage } from "../modelImageCompatibility.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { decodeArtifactManifest } from "../artifacts/ArtifactManifest.ts";

export const ASSET_ROUTE_PREFIX = "/api/assets";

const SIGNING_SECRET_NAME = "asset-access-signing-key";
const ASSET_TOKEN_TTL_MS = 60 * 60 * 1000;
/**
 * Long enough to leave an artifact open. A page keeps the link it loaded with,
 * so a video's next byte range needs it to still work, and a revision never
 * changes, so the link has nothing to go stale against.
 */
const ARTIFACT_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
// A link to an arbitrary host file works for whoever holds it, so it outlives the
// tap by minutes. It stays longer than the client's five-minute reuse of a result.
const THREAD_FILE_TOKEN_TTL_MS = 15 * 60 * 1000;
const PROJECT_FAVICON_TOKEN_BUCKET_MS = 30 * 60 * 1000;
const PROJECT_FAVICON_VERSION_PREFIX = "v";
const PREVIEW_ASSET_EXTENSIONS = new Set([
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
const ARTIFACT_ASSET_EXTENSIONS = new Set([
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
const WORKSPACE_RASTER_IMAGE_EXTENSIONS = new Set([
  ".avif",
  ".gif",
  ".ico",
  ".jpeg",
  ".jpg",
  ".png",
  ".webp",
]);

type WorkspaceRasterMimeType =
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
type WorkspaceRasterValidity =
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
type AssetClaims = typeof AssetClaimsSchema.Type;
type ArtifactAssetResource = Extract<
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

function decodeRelativePath(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

const optionOnNotFound = <A, R>(
  effect: Effect.Effect<A, PlatformError.PlatformError, R>,
): Effect.Effect<Option.Option<A>, PlatformError.PlatformError, R> =>
  effect.pipe(
    Effect.map(Option.some),
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed(Option.none<A>()) : Effect.fail(error),
    }),
  );

const resolveCanonicalWorkspaceFile = Effect.fn("AssetAccess.resolveCanonicalWorkspaceFile")(
  function* (input: { readonly workspaceRoot: string; readonly relativePath: string }) {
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
    if (Option.isNone(canonicalRoot) || Option.isNone(canonicalFile)) return null;

    const path = yield* Path.Path;
    const relative = path.relative(canonicalRoot.value, canonicalFile.value);
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return null;

    const info = yield* optionOnNotFound(fileSystem.stat(canonicalFile.value));
    return Option.isSome(info) && info.value.type === "File" ? canonicalFile.value : null;
  },
);

const resolveCanonicalWorkspaceFileForRequest = (input: {
  readonly workspaceRoot: string;
  readonly relativePath: string;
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

const WORKSPACE_RASTER_SNIFF_BYTES = 64;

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

const resolveSensitiveHostOptions = Effect.fn("AssetAccess.resolveSensitiveHostOptions")(
  function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const [stateDir, baseDir, homeDir] = yield* Effect.all([
      fileSystem.realPath(config.stateDir).pipe(Effect.orElseSucceed(() => config.stateDir)),
      fileSystem.realPath(config.baseDir).pipe(Effect.orElseSucceed(() => config.baseDir)),
      fileSystem.realPath(NodeOS.homedir()).pipe(Effect.orElseSucceed(() => NodeOS.homedir())),
    ]);
    return { stateDir, baseDir, homeDir };
  },
);

const validateWorkspaceRasterImage = Effect.fn("AssetAccess.validateWorkspaceRasterImage")(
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

const workspaceRasterImageValidity = Effect.fn("AssetAccess.workspaceRasterImageValidity")(
  function* (canonicalFile: string, extension: string) {
    if (!WORKSPACE_RASTER_IMAGE_EXTENSIONS.has(extension)) return { valid: true };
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

const signAssetClaims = Effect.fn("AssetAccess.signAssetClaims")(function* (input: {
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

/** Issue one host-relative capability for a published artifact revision or icon. */
export const issueArtifactAssetUrl = Effect.fn("AssetAccess.issueArtifactAssetUrl")(function* (
  resource: ArtifactAssetResource,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const expiresAt = (yield* Clock.currentTimeMillis) + ARTIFACT_TOKEN_TTL_MS;
  const revisionRoot = path.join(
    config.artifactsDir,
    resource.artifactId,
    "revisions",
    String(resource.revision),
  );
  let claims: AssetClaims;
  let fileName: string;

  if (resource._tag === "artifact-revision") {
    const normalizedPath = resource.path.trim().replaceAll("\\", "/");
    const segments = normalizedPath.split("/");
    if (
      normalizedPath.startsWith("/") ||
      normalizedPath.includes("\0") ||
      segments.some(
        (segment) =>
          segment === "" || segment === "." || segment === ".." || segment.startsWith("."),
      ) ||
      !ARTIFACT_ASSET_EXTENSIONS.has(path.extname(normalizedPath).toLowerCase())
    ) {
      return yield* new AssetPreviewTypeValidationError({ resource });
    }
    const canonicalFile = yield* resolveCanonicalWorkspaceFile({
      workspaceRoot: revisionRoot,
      relativePath: normalizedPath,
    }).pipe(
      Effect.mapError((cause) => new AssetWorkspaceAssetInspectionError({ resource, cause })),
    );
    if (!canonicalFile) {
      return yield* new AssetWorkspaceAssetNotFoundError({ resource });
    }
    claims = {
      version: 1,
      kind: "artifact-revision",
      artifactId: resource.artifactId,
      revision: resource.revision,
      baseRelativePath: ".",
      expiresAt,
    };
    fileName = normalizedPath;
  } else {
    const canonicalIcon = yield* resolveCanonicalWorkspaceFile({
      workspaceRoot: revisionRoot,
      relativePath: "icon.svg",
    }).pipe(
      Effect.mapError((cause) => new AssetWorkspaceAssetInspectionError({ resource, cause })),
    );
    if (!canonicalIcon) {
      return yield* new AssetWorkspaceAssetNotFoundError({ resource });
    }
    claims = {
      version: 1,
      kind: "artifact-icon",
      artifactId: resource.artifactId,
      revision: resource.revision,
      expiresAt,
    };
    fileName = "icon.svg";
  }

  // The canonical address stays host-relative; callers select the owning
  // environment and prepend its current origin rather than baking localhost.
  return yield* signAssetClaims({ resource, claims, fileName, expiresAt });
});

export const issueAssetUrl = Effect.fn("AssetAccess.issueAssetUrl")(function* (input: {
  readonly resource: AssetResource;
  readonly workspaceRoot?: string;
  readonly allowExternalExactImage?: boolean;
  /** The caller verified the exact path against a message or file tool in the thread. */
  readonly threadNamesFile?: boolean;
}) {
  if (input.resource._tag === "artifact-revision" || input.resource._tag === "artifact-icon") {
    return yield* issueArtifactAssetUrl(input.resource);
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const issuedAt = yield* Clock.currentTimeMillis;
  // Rounded so that asking again within the hour gives the same link, good for
  // one to two hours. A link made fresh per request was a new address every
  // time, and a browser cannot reuse a cached image under a new address: a
  // phone downloaded the same pictures again on every refresh.
  let expiresAt = (Math.floor(issuedAt / ASSET_TOKEN_TTL_MS) + 2) * ASSET_TOKEN_TTL_MS;
  let claims: AssetClaims;
  let fileName: string;

  switch (input.resource._tag) {
    case "workspace-file": {
      if (!input.workspaceRoot) {
        return yield* new AssetWorkspaceContextNotFoundError({
          resource: input.resource,
        });
      }
      const workspaceRoot = yield* workspacePaths.normalizeWorkspaceRoot(input.workspaceRoot).pipe(
        Effect.mapError(
          (cause) =>
            new AssetWorkspaceRootNormalizationError({
              resource: input.resource,
              cause,
            }),
        ),
      );
      const normalizedResourcePath = normalizeEmbeddedWindowsAbsolutePath(input.resource.path);
      const resourcePathIsAbsolute = path.isAbsolute(normalizedResourcePath);
      const relativePath = resourcePathIsAbsolute
        ? path.relative(workspaceRoot, normalizedResourcePath)
        : normalizedResourcePath;
      const resourcePathIsOutsideRoot =
        relativePath === ".." ||
        relativePath.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativePath);

      if (resourcePathIsAbsolute && resourcePathIsOutsideRoot && input.allowExternalExactImage) {
        const extension = path.extname(normalizedResourcePath).toLowerCase();
        if (
          !isWorkspaceImagePreviewPath(normalizedResourcePath) ||
          !WORKSPACE_RASTER_IMAGE_EXTENSIONS.has(extension)
        ) {
          return yield* new AssetPreviewTypeValidationError({
            resource: input.resource,
          });
        }
        const canonicalFile = yield* optionOnNotFound(
          fileSystem.realPath(normalizedResourcePath),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new AssetWorkspaceAssetInspectionError({
                resource: input.resource,
                cause,
              }),
          ),
        );
        if (Option.isNone(canonicalFile)) {
          return yield* new AssetWorkspaceAssetNotFoundError({
            resource: input.resource,
          });
        }
        const config = yield* ServerConfig.ServerConfig;
        if (
          isHardDeniedSensitiveHostPath(canonicalFile.value, {
            stateDir: config.stateDir,
            baseDir: config.baseDir,
            homeDir: NodeOS.homedir(),
          })
        ) {
          return yield* new AssetThreadFileRefusedError({
            resource: input.resource,
            reason: "sensitive-path",
          });
        }
        const info = yield* optionOnNotFound(fileSystem.stat(canonicalFile.value)).pipe(
          Effect.mapError(
            (cause) =>
              new AssetWorkspaceAssetInspectionError({
                resource: input.resource,
                cause,
              }),
          ),
        );
        if (Option.isNone(info) || info.value.type !== "File") {
          return yield* new AssetWorkspaceAssetNotFoundError({
            resource: input.resource,
          });
        }
        yield* validateWorkspaceRasterImage({
          resource: input.resource,
          canonicalFile: canonicalFile.value,
          extension,
        });
        claims = {
          version: 1,
          kind: "external-image-exact",
          canonicalFile: canonicalFile.value,
          expiresAt,
        };
        fileName = path.basename(canonicalFile.value);
        break;
      }

      const resolved = yield* workspacePaths
        .resolveRelativePathWithinRoot({ workspaceRoot, relativePath })
        .pipe(
          Effect.mapError(
            (cause) =>
              new AssetWorkspacePathValidationError({
                resource: input.resource,
                cause,
              }),
          ),
        );
      // Media and 3D model viewers use the same workspace authorization as other previews.
      if (
        !isWorkspacePreviewEntryPath(resolved.relativePath) &&
        !isWorkspaceVideoPreviewPath(resolved.relativePath) &&
        !isWorkspaceAudioPreviewPath(resolved.relativePath) &&
        !isWorkspaceModelPreviewPath(resolved.relativePath)
      ) {
        return yield* new AssetPreviewTypeValidationError({
          resource: input.resource,
        });
      }
      const canonicalFile = yield* resolveCanonicalWorkspaceFile({
        workspaceRoot,
        relativePath: resolved.relativePath,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new AssetWorkspaceAssetInspectionError({
              resource: input.resource,
              cause,
            }),
        ),
      );
      if (!canonicalFile) {
        return yield* new AssetWorkspaceAssetNotFoundError({
          resource: input.resource,
        });
      }
      yield* validateWorkspaceRasterImage({
        resource: input.resource,
        canonicalFile,
        extension: path.extname(resolved.relativePath).toLowerCase(),
      });
      const canonicalWorkspaceRoot = yield* fileSystem.realPath(workspaceRoot).pipe(
        Effect.mapError(
          (cause) =>
            new AssetWorkspaceResolutionError({
              resource: input.resource,
              cause,
            }),
        ),
      );
      claims =
        isWorkspaceImagePreviewPath(resolved.relativePath) ||
        isWorkspaceModelPreviewPath(resolved.relativePath)
          ? {
              version: 1,
              kind: "workspace-file-exact",
              workspaceRoot: canonicalWorkspaceRoot,
              relativePath: resolved.relativePath,
              expiresAt,
            }
          : {
              version: 1,
              kind: "workspace-file",
              workspaceRoot: canonicalWorkspaceRoot,
              baseRelativePath: path.dirname(resolved.relativePath),
              expiresAt,
            };
      fileName = path.basename(resolved.relativePath);
      break;
    }
    case "thread-file": {
      if (!input.threadNamesFile) {
        return yield* new AssetThreadFileRefusedError({
          resource: input.resource,
          reason: "not-named",
        });
      }
      const requestedFile = normalizeEmbeddedWindowsAbsolutePath(input.resource.path);
      if (!path.isAbsolute(requestedFile)) {
        return yield* new AssetWorkspacePathValidationError({
          resource: input.resource,
          cause: new Error("A chat file link needs an absolute path."),
        });
      }
      const canonicalFile = yield* optionOnNotFound(fileSystem.realPath(requestedFile)).pipe(
        Effect.mapError(
          (cause) =>
            new AssetWorkspaceAssetInspectionError({
              resource: input.resource,
              cause,
            }),
        ),
      );
      if (Option.isNone(canonicalFile)) {
        return yield* new AssetWorkspaceAssetNotFoundError({
          resource: input.resource,
        });
      }
      const config = yield* ServerConfig.ServerConfig;
      if (
        isHardDeniedSensitiveHostPath(canonicalFile.value, {
          stateDir: config.stateDir,
          baseDir: config.baseDir,
          homeDir: NodeOS.homedir(),
        })
      ) {
        return yield* new AssetThreadFileRefusedError({
          resource: input.resource,
          reason: "sensitive-path",
        });
      }
      const info = yield* optionOnNotFound(fileSystem.stat(canonicalFile.value)).pipe(
        Effect.mapError(
          (cause) =>
            new AssetWorkspaceAssetInspectionError({
              resource: input.resource,
              cause,
            }),
        ),
      );
      if (Option.isNone(info)) {
        return yield* new AssetWorkspaceAssetNotFoundError({
          resource: input.resource,
        });
      }
      if (info.value.type !== "File" && info.value.type !== "Directory") {
        return yield* new AssetThreadFileRefusedError({
          resource: input.resource,
          reason: "not-a-file",
        });
      }
      expiresAt = issuedAt + THREAD_FILE_TOKEN_TTL_MS;
      if (info.value.type === "Directory") {
        claims = {
          version: 1,
          kind: "thread-dir-tree",
          canonicalDir: canonicalFile.value,
          expiresAt,
        };
        fileName = path.basename(canonicalFile.value) || "folder";
      } else {
        claims = {
          version: 1,
          kind: "thread-file-exact",
          canonicalFile: canonicalFile.value,
          expiresAt,
        };
        fileName = path.basename(canonicalFile.value);
      }
      break;
    }
    case "attachment": {
      const config = yield* ServerConfig.ServerConfig;
      const attachmentPath = yield* resolveAttachmentPathByIdEffect({
        attachmentsDir: config.attachmentsDir,
        attachmentId: input.resource.attachmentId,
      });
      if (!attachmentPath) {
        return yield* new AssetAttachmentNotFoundError({
          resource: input.resource,
        });
      }
      claims = {
        version: 1,
        kind: "attachment",
        attachmentId: input.resource.attachmentId,
        expiresAt,
      };
      fileName = path.basename(attachmentPath);
      break;
    }
    case "project-favicon": {
      const workspaceRoot = yield* workspacePaths.normalizeWorkspaceRoot(input.resource.cwd).pipe(
        Effect.mapError(
          (cause) =>
            new AssetWorkspaceRootNormalizationError({
              resource: input.resource,
              cause,
            }),
        ),
      );
      const canonicalWorkspaceRoot = yield* fileSystem.realPath(workspaceRoot).pipe(
        Effect.mapError(
          (cause) =>
            new AssetWorkspaceResolutionError({
              resource: input.resource,
              cause,
            }),
        ),
      );
      const config = yield* ServerConfig.ServerConfig;
      const sensitiveOptions = {
        stateDir: config.stateDir,
        baseDir: config.baseDir,
        homeDir: NodeOS.homedir(),
      };
      if (isHardDeniedSensitiveHostPath(canonicalWorkspaceRoot, sensitiveOptions)) {
        return yield* new AssetProjectFaviconNotFoundError({
          resource: input.resource,
        });
      }
      const faviconResolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
      const faviconPath = yield* faviconResolver.resolvePath(workspaceRoot).pipe(
        Effect.mapError(
          (cause) =>
            new AssetProjectFaviconResolutionError({
              resource: input.resource,
              cause,
            }),
        ),
      );
      const relativePath = faviconPath ? path.relative(workspaceRoot, faviconPath) : null;
      const canonicalFaviconPath = relativePath
        ? yield* resolveCanonicalWorkspaceFile({ workspaceRoot, relativePath }).pipe(
            Effect.mapError(
              (cause) =>
                new AssetProjectFaviconInspectionError({
                  resource: input.resource,
                  cause,
                }),
            ),
          )
        : null;
      if (
        relativePath &&
        (!canonicalFaviconPath ||
          !ProjectFaviconResolver.isAllowedProjectFaviconPath(canonicalFaviconPath) ||
          isHardDeniedSensitiveHostPath(canonicalFaviconPath, sensitiveOptions))
      ) {
        return yield* new AssetProjectFaviconNotFoundError({
          resource: input.resource,
        });
      }
      claims = {
        version: 1,
        kind: "project-favicon",
        workspaceRoot: canonicalWorkspaceRoot,
        relativePath,
        expiresAt,
      };
      if (relativePath && canonicalFaviconPath) {
        const faviconStat = yield* fileSystem.stat(canonicalFaviconPath).pipe(
          Effect.mapError(
            (cause) =>
              new AssetProjectFaviconInspectionError({
                resource: input.resource,
                cause,
              }),
          ),
        );
        if (
          faviconStat.type !== "File" ||
          Number(faviconStat.size) > ProjectFaviconResolver.MAX_PROJECT_FAVICON_BYTES
        ) {
          return yield* new AssetProjectFaviconNotFoundError({
            resource: input.resource,
          });
        }
        const crypto = yield* Crypto.Crypto;
        const faviconBytes = yield* fileSystem.readFile(canonicalFaviconPath).pipe(
          Effect.mapError(
            (cause) =>
              new AssetProjectFaviconInspectionError({
                resource: input.resource,
                cause,
              }),
          ),
        );
        const revision = yield* crypto.digest("SHA-256", faviconBytes).pipe(
          Effect.map(Encoding.encodeHex),
          Effect.mapError(
            (cause) =>
              new AssetProjectFaviconInspectionError({
                resource: input.resource,
                cause,
              }),
          ),
        );
        fileName = `${PROJECT_FAVICON_VERSION_PREFIX}${revision}-${path.basename(relativePath)}`;
      } else {
        fileName = PROJECT_FAVICON_FALLBACK_MARKER;
      }
      break;
    }
  }

  if (claims.kind === "project-favicon") {
    const issuedAt = yield* Clock.currentTimeMillis;
    expiresAt =
      (Math.floor(issuedAt / PROJECT_FAVICON_TOKEN_BUCKET_MS) + 2) *
      PROJECT_FAVICON_TOKEN_BUCKET_MS;
    claims = { ...claims, expiresAt };
  }
  return yield* signAssetClaims({
    resource: input.resource,
    claims,
    fileName,
    expiresAt,
  });
});

export const resolveAsset = Effect.fn("AssetAccess.resolveAsset")(function* (
  token: string,
  relativePath: string,
) {
  const [encodedPayload, signature] = token.split(".");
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

  if (claims.kind === "artifact-revision" || claims.kind === "artifact-icon") {
    const decodedPath = decodeRelativePath(relativePath);
    if (decodedPath === null) return null;
    const path = yield* Path.Path;
    const segments = decodedPath.split(/[\\/]/u);
    if (
      decodedPath.length === 0 ||
      decodedPath.includes("\0") ||
      segments.some((segment) => segment === "." || segment === ".." || segment.startsWith(".")) ||
      !ARTIFACT_ASSET_EXTENSIONS.has(path.extname(decodedPath).toLowerCase())
    ) {
      return null;
    }
    if (claims.kind === "artifact-icon" && decodedPath !== "icon.svg") return null;
    const config = yield* ServerConfig.ServerConfig;
    const revisionRoot = path.join(
      config.artifactsDir,
      claims.artifactId,
      "revisions",
      String(claims.revision),
    );
    const requestedPath =
      claims.kind === "artifact-icon"
        ? "icon.svg"
        : claims.baseRelativePath === "."
          ? decodedPath
          : path.join(claims.baseRelativePath, decodedPath);
    let artifactContentType = "image/svg+xml";
    if (claims.kind === "artifact-revision") {
      const fileSystem = yield* FileSystem.FileSystem;
      const manifestJson = yield* fileSystem
        .readFileString(path.join(revisionRoot, ".manifest.json"))
        .pipe(Effect.orElseSucceed(() => null));
      if (!manifestJson) return null;
      const manifest = Option.getOrNull(decodeArtifactManifest(manifestJson));
      if (!manifest) return null;
      const normalizedRequestedPath = requestedPath.replaceAll("\\", "/");
      const manifestFile = manifest.files.find((file) => file.path === normalizedRequestedPath);
      if (!manifestFile) return null;
      artifactContentType = manifestFile.contentType;
    }
    const artifactFile = yield* resolveCanonicalWorkspaceFileForRequest({
      workspaceRoot: revisionRoot,
      relativePath: requestedPath,
    });
    return artifactFile
      ? ({
          kind: "file",
          path: artifactFile,
          artifact: true,
          contentType: ensureUtf8Charset(artifactContentType),
        } satisfies ResolvedAsset)
      : null;
  }

  if (claims.kind === "attachment") {
    const config = yield* ServerConfig.ServerConfig;
    const attachmentPath = yield* resolveAttachmentPathByIdEffect({
      attachmentsDir: config.attachmentsDir,
      attachmentId: claims.attachmentId,
    });
    if (!attachmentPath) return null;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const info = yield* optionOnNotFound(fileSystem.stat(attachmentPath)).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Failed to inspect attachment asset.", {
          attachmentId: claims.attachmentId,
          path: attachmentPath,
          cause,
        }),
      ),
      Effect.orElseSucceed(() => Option.none()),
    );
    if (Option.isNone(info) || info.value.type !== "File") return null;

    const extension = path.extname(attachmentPath).toLowerCase();
    if (extension === ".wav") {
      return {
        kind: "file",
        path: attachmentPath,
        contentType: "audio/wav",
        immutable: true,
      } satisfies ResolvedAsset;
    }
    // An attachment is written once under its id and never rewritten. Sent
    // `no-store`, a phone downloaded every picture in a chat again each time
    // it was shown.
    if (extension !== ".heic" && extension !== ".heif") {
      return { kind: "file", path: attachmentPath, immutable: true } satisfies ResolvedAsset;
    }

    const bytes = yield* fileSystem.readFile(attachmentPath).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Failed to read legacy HEIC attachment asset.", {
          attachmentId: claims.attachmentId,
          path: attachmentPath,
          cause,
        }),
      ),
      Effect.orElseSucceed(() => null),
    );
    if (!bytes) return null;

    const converted = yield* Effect.tryPromise(() =>
      prepareModelCompatibleImage({
        bytes,
        mimeType: extension === ".heif" ? "image/heif" : "image/heic",
        name: path.basename(attachmentPath),
        maxOutputBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
      }),
    ).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Failed to convert legacy HEIC attachment preview.", {
          attachmentId: claims.attachmentId,
          path: attachmentPath,
          cause,
        }),
      ),
      Effect.orElseSucceed(() => null),
    );
    return converted
      ? ({
          kind: "bytes",
          bytes: converted.bytes,
          contentType: converted.mimeType,
          immutable: true,
        } satisfies ResolvedAsset)
      : null;
  }

  if (claims.kind === "project-favicon") {
    if (claims.relativePath === null) return null;
    const faviconPath = yield* resolveCanonicalWorkspaceFileForRequest({
      workspaceRoot: claims.workspaceRoot,
      relativePath: claims.relativePath,
    });
    if (!faviconPath || !ProjectFaviconResolver.isAllowedProjectFaviconPath(faviconPath)) {
      return null;
    }
    const config = yield* ServerConfig.ServerConfig;
    if (
      isHardDeniedSensitiveHostPath(faviconPath, {
        stateDir: config.stateDir,
        baseDir: config.baseDir,
        homeDir: NodeOS.homedir(),
      })
    ) {
      return null;
    }
    const fileSystem = yield* FileSystem.FileSystem;
    const info = yield* fileSystem.stat(faviconPath).pipe(Effect.orElseSucceed(() => null));
    if (
      info?.type !== "File" ||
      Number(info.size) > ProjectFaviconResolver.MAX_PROJECT_FAVICON_BYTES
    ) {
      return null;
    }
    return { kind: "file", path: faviconPath, revisioned: true } satisfies ResolvedAsset;
  }

  const decodedPath = decodeRelativePath(relativePath);
  if (decodedPath === null) return null;
  const path = yield* Path.Path;
  if (claims.kind === "thread-file-exact") {
    if (decodedPath !== path.basename(claims.canonicalFile)) return null;
    const fileSystem = yield* FileSystem.FileSystem;
    const liveCanonicalFile = yield* fileSystem
      .realPath(claims.canonicalFile)
      .pipe(Effect.orElseSucceed(() => null));
    if (liveCanonicalFile === null) return null;
    const sensitiveOptions = yield* resolveSensitiveHostOptions();
    if (isHardDeniedSensitiveHostPath(liveCanonicalFile, sensitiveOptions)) {
      return null;
    }
    const info = yield* fileSystem.stat(liveCanonicalFile).pipe(Effect.orElseSucceed(() => null));
    return info?.type === "File"
      ? ({ kind: "file", path: liveCanonicalFile, fileViewer: true } satisfies ResolvedAsset)
      : null;
  }
  if (claims.kind === "thread-dir-tree") {
    const rootName = path.basename(claims.canonicalDir) || "folder";
    const trimmedPath = decodedPath.replace(/\/+$/u, "");
    if (trimmedPath !== rootName && !trimmedPath.startsWith(`${rootName}/`)) {
      return null;
    }
    const subPath = trimmedPath === rootName ? "" : trimmedPath.slice(rootName.length + 1);
    const segments = subPath.length === 0 ? [] : subPath.split(/[\\/]/u);
    if (
      subPath.includes("\0") ||
      segments.some((segment) => segment === "" || segment === "." || segment === "..")
    ) {
      return null;
    }
    const candidate =
      segments.length === 0 ? claims.canonicalDir : path.resolve(claims.canonicalDir, ...segments);
    const fileSystem = yield* FileSystem.FileSystem;
    const canonicalTarget = yield* fileSystem
      .realPath(candidate)
      .pipe(Effect.orElseSucceed(() => null));
    if (canonicalTarget === null) return null;
    const rootPrefix = claims.canonicalDir.endsWith(path.sep)
      ? claims.canonicalDir
      : `${claims.canonicalDir}${path.sep}`;
    if (canonicalTarget !== claims.canonicalDir && !canonicalTarget.startsWith(rootPrefix)) {
      return null;
    }
    const config = yield* ServerConfig.ServerConfig;
    if (
      isHardDeniedSensitiveHostPath(canonicalTarget, {
        stateDir: config.stateDir,
        baseDir: config.baseDir,
        homeDir: NodeOS.homedir(),
      })
    ) {
      return null;
    }
    const info = yield* fileSystem.stat(canonicalTarget).pipe(Effect.orElseSucceed(() => null));
    if (info?.type === "File") {
      return { kind: "file", path: canonicalTarget, fileViewer: true } satisfies ResolvedAsset;
    }
    if (info?.type === "Directory") {
      return {
        kind: "directory",
        path: canonicalTarget,
        rootPath: claims.canonicalDir,
        tokenPrefix: `${ASSET_ROUTE_PREFIX}/${token}/${encodeURIComponent(rootName)}`,
        fileViewer: true,
      } satisfies ResolvedAsset;
    }
    return null;
  }
  if (claims.kind === "external-image-exact") {
    if (decodedPath !== path.basename(claims.canonicalFile)) return null;
    const fileSystem = yield* FileSystem.FileSystem;
    const liveCanonicalFile = yield* fileSystem
      .realPath(claims.canonicalFile)
      .pipe(Effect.orElseSucceed(() => null));
    if (liveCanonicalFile === null) return null;
    const sensitiveOptions = yield* resolveSensitiveHostOptions();
    if (isHardDeniedSensitiveHostPath(liveCanonicalFile, sensitiveOptions)) {
      return null;
    }
    const extension = path.extname(liveCanonicalFile).toLowerCase();
    const validity = yield* workspaceRasterImageValidity(liveCanonicalFile, extension).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Failed to revalidate external image asset.", {
          path: liveCanonicalFile,
          cause,
        }),
      ),
      Effect.orElseSucceed((): WorkspaceRasterValidity => ({ valid: false })),
    );
    return validity.valid
      ? ({
          kind: "file",
          path: liveCanonicalFile,
          ...(validity.contentType ? { contentType: validity.contentType } : {}),
        } satisfies ResolvedAsset)
      : null;
  }
  if (claims.kind === "workspace-file-exact") {
    if (decodedPath !== path.basename(claims.relativePath)) return null;
    const exactWorkspaceFile = yield* resolveCanonicalWorkspaceFileForRequest({
      workspaceRoot: claims.workspaceRoot,
      relativePath: claims.relativePath,
    });
    if (!exactWorkspaceFile) return null;
    const extension = path.extname(claims.relativePath).toLowerCase();
    const validity = yield* workspaceRasterImageValidity(exactWorkspaceFile, extension).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Failed to revalidate workspace image asset.", {
          path: exactWorkspaceFile,
          cause,
        }),
      ),
      Effect.orElseSucceed((): WorkspaceRasterValidity => ({ valid: false })),
    );
    if (!validity.valid) return null;
    const exactContentType = validity.contentType ?? workspaceModelMimeType(exactWorkspaceFile);
    return {
      kind: "file",
      path: exactWorkspaceFile,
      ...(exactContentType ? { contentType: exactContentType } : {}),
    } satisfies ResolvedAsset;
  }
  const segments = decodedPath.split(/[\\/]/);
  if (
    decodedPath.length === 0 ||
    decodedPath.includes("\0") ||
    segments.some((segment) => segment === "." || segment === ".." || segment.startsWith(".")) ||
    !PREVIEW_ASSET_EXTENSIONS.has(path.extname(decodedPath).toLowerCase())
  ) {
    return null;
  }
  const joinedRelativePath =
    claims.baseRelativePath === "." ? decodedPath : path.join(claims.baseRelativePath, decodedPath);
  const workspaceFile = yield* resolveCanonicalWorkspaceFileForRequest({
    workspaceRoot: claims.workspaceRoot,
    relativePath: joinedRelativePath,
  });
  if (!workspaceFile) return null;
  // Name the video type explicitly. Extension tables disagree about QuickTime,
  // and a `<video>` given the wrong type refuses to decode a file it could
  // otherwise play.
  const mediaContentType =
    workspaceVideoMimeType(workspaceFile) ??
    workspaceAudioMimeType(workspaceFile) ??
    workspaceModelMimeType(workspaceFile);
  return mediaContentType
    ? ({ kind: "file", path: workspaceFile, contentType: mediaContentType } satisfies ResolvedAsset)
    : ({ kind: "file", path: workspaceFile } satisfies ResolvedAsset);
});
