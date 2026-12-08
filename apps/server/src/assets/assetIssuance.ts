import type { AssetResource } from "@t3tools/contracts";
import {
  AssetAttachmentNotFoundError,
  AssetPreviewTypeValidationError,
  AssetProjectFaviconInspectionError,
  AssetProjectFaviconNotFoundError,
  AssetProjectFaviconResolutionError,
  AssetThreadFileRefusedError,
  AssetWorkspaceAssetInspectionError,
  AssetWorkspaceAssetNotFoundError,
  AssetWorkspaceContextNotFoundError,
  AssetWorkspacePathValidationError,
  AssetWorkspaceResolutionError,
  AssetWorkspaceRootNormalizationError,
} from "@t3tools/contracts";
import {
  isWorkspaceAudioPreviewPath,
  isWorkspaceImagePreviewPath,
  isWorkspaceModelPreviewPath,
  isWorkspacePreviewEntryPath,
  isWorkspaceVideoPreviewPath,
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

import { isSafeArtifactDirectoryName } from "../artifacts/threadArtifactValidation.ts";
import { resolveAttachmentPathByIdEffect } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import {
  isForbiddenWorkspaceRootPath,
  isHardDeniedSensitiveHostPath,
  isUncPath,
} from "../fileView.ts";
import { hasGitMetadataSegment } from "../pathSecurity.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  ARTIFACT_ASSET_EXTENSIONS,
  ARTIFACT_TOKEN_TTL_MS,
  ASSET_TOKEN_TTL_MS,
  PROJECT_FAVICON_TOKEN_BUCKET_MS,
  PROJECT_FAVICON_VERSION_PREFIX,
  THREAD_FILE_TOKEN_TTL_MS,
  WORKSPACE_RASTER_IMAGE_EXTENSIONS,
  optionOnNotFound,
  resolveCanonicalWorkspaceFile,
  resolveSensitiveHostOptions,
  signAssetClaims,
  validateWorkspaceRasterImage,
  type ArtifactAssetResource,
  type AssetClaims,
} from "./assetTokens.ts";

/** Issue one host-relative capability for a published artifact revision or icon. */
export const issueArtifactAssetUrl = Effect.fn("AssetAccess.issueArtifactAssetUrl")(function* (
  resource: ArtifactAssetResource,
) {
  const path = yield* Path.Path;
  if (!isSafeArtifactDirectoryName(path, resource.artifactId)) {
    return yield* new AssetPreviewTypeValidationError({ resource });
  }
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
      allowServerOwnedRoot: true,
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
      allowServerOwnedRoot: true,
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

const buildWorkspaceFileClaim = Effect.fn("AssetAccess.buildWorkspaceFileClaim")(function* (input: {
  readonly resource: Extract<AssetResource, { readonly _tag: "workspace-file" }>;
  readonly workspaceRoot?: string;
  readonly allowExternalExactImage?: boolean;
  readonly expiresAt: number;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;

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
  if (isUncPath(input.resource.path) || isUncPath(normalizedResourcePath)) {
    return yield* new AssetThreadFileRefusedError({
      resource: input.resource,
      reason: "sensitive-path",
    });
  }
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
    const canonicalFile = yield* optionOnNotFound(fileSystem.realPath(normalizedResourcePath)).pipe(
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
    const sensitiveOptions = yield* resolveSensitiveHostOptions();
    if (
      isUncPath(canonicalFile.value) ||
      hasGitMetadataSegment(normalizedResourcePath) ||
      hasGitMetadataSegment(canonicalFile.value) ||
      isHardDeniedSensitiveHostPath(canonicalFile.value, sensitiveOptions)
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
    const claims: AssetClaims = {
      version: 1,
      kind: "external-image-exact",
      canonicalFile: canonicalFile.value,
      expiresAt: input.expiresAt,
    };
    return { claims, fileName: path.basename(canonicalFile.value), expiresAt: input.expiresAt };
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
  const claims: AssetClaims =
    isWorkspaceImagePreviewPath(resolved.relativePath) ||
    isWorkspaceModelPreviewPath(resolved.relativePath)
      ? {
          version: 1,
          kind: "workspace-file-exact",
          workspaceRoot: canonicalWorkspaceRoot,
          relativePath: resolved.relativePath,
          expiresAt: input.expiresAt,
        }
      : {
          version: 1,
          kind: "workspace-file",
          workspaceRoot: canonicalWorkspaceRoot,
          baseRelativePath: path.dirname(resolved.relativePath),
          expiresAt: input.expiresAt,
        };
  return { claims, fileName: path.basename(resolved.relativePath), expiresAt: input.expiresAt };
});

const buildThreadFileClaim = Effect.fn("AssetAccess.buildThreadFileClaim")(function* (input: {
  readonly resource: Extract<AssetResource, { readonly _tag: "thread-file" }>;
  readonly threadNamesFile?: boolean;
  readonly issuedAt: number;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  if (!input.threadNamesFile) {
    return yield* new AssetThreadFileRefusedError({
      resource: input.resource,
      reason: "not-named",
    });
  }
  const requestedFile = normalizeEmbeddedWindowsAbsolutePath(input.resource.path);
  if (isUncPath(input.resource.path) || isUncPath(requestedFile)) {
    return yield* new AssetThreadFileRefusedError({
      resource: input.resource,
      reason: "sensitive-path",
    });
  }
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
  const sensitiveOptions = yield* resolveSensitiveHostOptions();
  if (
    isUncPath(canonicalFile.value) ||
    hasGitMetadataSegment(requestedFile) ||
    hasGitMetadataSegment(canonicalFile.value) ||
    isHardDeniedSensitiveHostPath(canonicalFile.value, sensitiveOptions)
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
  const expiresAt = input.issuedAt + THREAD_FILE_TOKEN_TTL_MS;
  if (info.value.type === "Directory") {
    // Never mint a recursive directory capability for filesystem roots, bare
    // `$HOME`, OS system trees (`/etc`, `/System`, `C:\Windows`), or broad
    // shared directories (`/Users`, `/home`, `/var`, `/tmp`).
    if (isForbiddenWorkspaceRootPath(canonicalFile.value, sensitiveOptions)) {
      return yield* new AssetThreadFileRefusedError({
        resource: input.resource,
        reason: "sensitive-path",
      });
    }
    const claims: AssetClaims = {
      version: 1,
      kind: "thread-dir-tree",
      canonicalDir: canonicalFile.value,
      expiresAt,
    };
    return { claims, fileName: path.basename(canonicalFile.value) || "folder", expiresAt };
  }
  const claims: AssetClaims = {
    version: 1,
    kind: "thread-file-exact",
    canonicalFile: canonicalFile.value,
    expiresAt,
  };
  return { claims, fileName: path.basename(canonicalFile.value), expiresAt };
});

const buildAttachmentClaim = Effect.fn("AssetAccess.buildAttachmentClaim")(function* (input: {
  readonly resource: Extract<AssetResource, { readonly _tag: "attachment" }>;
  readonly expiresAt: number;
}) {
  const path = yield* Path.Path;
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
  const claims: AssetClaims = {
    version: 1,
    kind: "attachment",
    attachmentId: input.resource.attachmentId,
    expiresAt: input.expiresAt,
  };
  return { claims, fileName: path.basename(attachmentPath), expiresAt: input.expiresAt };
});

const buildProjectFaviconClaim = Effect.fn("AssetAccess.buildProjectFaviconClaim")(function* (
  resource: Extract<AssetResource, { readonly _tag: "project-favicon" }>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;

  if (isUncPath(resource.cwd) || hasGitMetadataSegment(resource.cwd)) {
    return yield* new AssetProjectFaviconNotFoundError({ resource });
  }
  const workspaceRoot = yield* workspacePaths.normalizeWorkspaceRoot(resource.cwd).pipe(
    Effect.mapError(
      (cause) =>
        new AssetWorkspaceRootNormalizationError({
          resource,
          cause,
        }),
    ),
  );
  if (isUncPath(workspaceRoot) || hasGitMetadataSegment(workspaceRoot)) {
    return yield* new AssetProjectFaviconNotFoundError({ resource });
  }
  const canonicalWorkspaceRoot = yield* fileSystem.realPath(workspaceRoot).pipe(
    Effect.mapError(
      (cause) =>
        new AssetWorkspaceResolutionError({
          resource,
          cause,
        }),
    ),
  );
  const sensitiveOptions = yield* resolveSensitiveHostOptions();
  if (isHardDeniedSensitiveHostPath(canonicalWorkspaceRoot, sensitiveOptions)) {
    return yield* new AssetProjectFaviconNotFoundError({ resource });
  }
  const faviconResolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
  const faviconPath = yield* faviconResolver.resolvePath(workspaceRoot).pipe(
    Effect.mapError(
      (cause) =>
        new AssetProjectFaviconResolutionError({
          resource,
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
              resource,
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
    return yield* new AssetProjectFaviconNotFoundError({ resource });
  }

  let fileName: string;
  if (relativePath && canonicalFaviconPath) {
    const faviconStat = yield* fileSystem.stat(canonicalFaviconPath).pipe(
      Effect.mapError(
        (cause) =>
          new AssetProjectFaviconInspectionError({
            resource,
            cause,
          }),
      ),
    );
    if (
      faviconStat.type !== "File" ||
      Number(faviconStat.size) > ProjectFaviconResolver.MAX_PROJECT_FAVICON_BYTES
    ) {
      return yield* new AssetProjectFaviconNotFoundError({ resource });
    }
    const crypto = yield* Crypto.Crypto;
    const faviconBytes = yield* fileSystem.readFile(canonicalFaviconPath).pipe(
      Effect.mapError(
        (cause) =>
          new AssetProjectFaviconInspectionError({
            resource,
            cause,
          }),
      ),
    );
    const revision = yield* crypto.digest("SHA-256", faviconBytes).pipe(
      Effect.map(Encoding.encodeHex),
      Effect.mapError(
        (cause) =>
          new AssetProjectFaviconInspectionError({
            resource,
            cause,
          }),
      ),
    );
    fileName = `${PROJECT_FAVICON_VERSION_PREFIX}${revision}-${path.basename(relativePath)}`;
  } else {
    fileName = PROJECT_FAVICON_FALLBACK_MARKER;
  }

  const issuedAt = yield* Clock.currentTimeMillis;
  const expiresAt =
    (Math.floor(issuedAt / PROJECT_FAVICON_TOKEN_BUCKET_MS) + 2) * PROJECT_FAVICON_TOKEN_BUCKET_MS;
  const claims: AssetClaims = {
    version: 1,
    kind: "project-favicon",
    workspaceRoot: canonicalWorkspaceRoot,
    relativePath,
    expiresAt,
  };
  return { claims, fileName, expiresAt };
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
  const issuedAt = yield* Clock.currentTimeMillis;
  // Rounded so that asking again within the hour gives the same link, good for
  // one to two hours. A link made fresh per request was a new address every
  // time, and a browser cannot reuse a cached image under a new address: a
  // phone downloaded the same pictures again on every refresh.
  const defaultExpiresAt = (Math.floor(issuedAt / ASSET_TOKEN_TTL_MS) + 2) * ASSET_TOKEN_TTL_MS;

  let claimResult: {
    readonly claims: AssetClaims;
    readonly fileName: string;
    readonly expiresAt: number;
  };
  switch (input.resource._tag) {
    case "workspace-file": {
      claimResult = yield* buildWorkspaceFileClaim({
        resource: input.resource,
        ...(input.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
        ...(input.allowExternalExactImage !== undefined
          ? { allowExternalExactImage: input.allowExternalExactImage }
          : {}),
        expiresAt: defaultExpiresAt,
      });
      break;
    }
    case "thread-file": {
      claimResult = yield* buildThreadFileClaim({
        resource: input.resource,
        ...(input.threadNamesFile !== undefined ? { threadNamesFile: input.threadNamesFile } : {}),
        issuedAt,
      });
      break;
    }
    case "attachment": {
      claimResult = yield* buildAttachmentClaim({
        resource: input.resource,
        expiresAt: defaultExpiresAt,
      });
      break;
    }
    case "project-favicon": {
      claimResult = yield* buildProjectFaviconClaim(input.resource);
      break;
    }
  }

  return yield* signAssetClaims({
    resource: input.resource,
    claims: claimResult.claims,
    fileName: claimResult.fileName,
    expiresAt: claimResult.expiresAt,
  });
});
