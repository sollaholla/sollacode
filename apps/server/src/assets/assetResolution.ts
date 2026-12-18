import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";
import {
  workspaceAudioMimeType,
  workspaceModelMimeType,
  workspaceVideoMimeType,
} from "@t3tools/shared/filePreview";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { decodeArtifactManifest } from "../artifacts/ArtifactManifest.ts";
import { isSafeArtifactDirectoryName } from "../artifacts/threadArtifactValidation.ts";
import { resolveAttachmentPathByIdEffect } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { normalizeContainmentPath } from "@t3tools/shared/fileView";
import {
  isForbiddenWorkspaceRootPath,
  isHardDeniedSensitiveHostPath,
  isPathWithinCanonicalRoot,
  isUncPath,
} from "../fileView.ts";
import { hasGitMetadataSegment, hasHiddenEnvSegment, isHiddenEnvSegment } from "../pathSecurity.ts";
import { prepareModelCompatibleImage } from "../modelImageCompatibility.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import {
  ARTIFACT_ASSET_EXTENSIONS,
  ASSET_ROUTE_PREFIX,
  PREVIEW_ASSET_EXTENSIONS,
  decodeRelativePath,
  ensureUtf8Charset,
  optionOnNotFound,
  resolveCanonicalWorkspaceFileForRequest,
  resolveSensitiveHostOptions,
  verifyAssetToken,
  workspaceRasterImageValidity,
  type AssetClaims,
  type ResolvedAsset,
  type WorkspaceRasterValidity,
} from "./assetTokens.ts";

const resolvedAsset = (asset: ResolvedAsset): ResolvedAsset => asset;

const resolveArtifactAsset = Effect.fn("AssetAccess.resolveArtifactAsset")(function* (
  claims: Extract<AssetClaims, { readonly kind: "artifact-revision" | "artifact-icon" }>,
  relativePath: string,
) {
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
  if (!isSafeArtifactDirectoryName(path, claims.artifactId)) return null;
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
    allowServerOwnedRoot: true,
  });
  return artifactFile
    ? resolvedAsset({
        kind: "file",
        path: artifactFile,
        artifact: true,
        contentType: ensureUtf8Charset(artifactContentType),
      })
    : null;
});

const resolveAttachmentAsset = Effect.fn("AssetAccess.resolveAttachmentAsset")(function* (
  claims: Extract<AssetClaims, { readonly kind: "attachment" }>,
) {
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
    return resolvedAsset({
      kind: "file",
      path: attachmentPath,
      contentType: "audio/wav",
      immutable: true,
    });
  }
  // An attachment is written once under its id and never rewritten. Sent
  // `no-store`, a phone downloaded every picture in a chat again each time
  // it was shown.
  if (extension !== ".heic" && extension !== ".heif") {
    return resolvedAsset({ kind: "file", path: attachmentPath, immutable: true });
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
    ? resolvedAsset({
        kind: "bytes",
        bytes: converted.bytes,
        contentType: converted.mimeType,
        immutable: true,
      })
    : null;
});

const resolveProjectFaviconAsset = Effect.fn("AssetAccess.resolveProjectFaviconAsset")(function* (
  claims: Extract<AssetClaims, { readonly kind: "project-favicon" }>,
) {
  if (claims.relativePath === null) return null;
  const faviconPath = yield* resolveCanonicalWorkspaceFileForRequest({
    workspaceRoot: claims.workspaceRoot,
    relativePath: claims.relativePath,
  });
  if (!faviconPath || !ProjectFaviconResolver.isAllowedProjectFaviconPath(faviconPath)) {
    return null;
  }
  const sensitiveOptions = yield* resolveSensitiveHostOptions();
  if (isHardDeniedSensitiveHostPath(faviconPath, sensitiveOptions)) {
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
  return resolvedAsset({ kind: "file", path: faviconPath, revisioned: true });
});

const resolveThreadFileExactAsset = Effect.fn("AssetAccess.resolveThreadFileExactAsset")(function* (
  claims: Extract<AssetClaims, { readonly kind: "thread-file-exact" }>,
  decodedPath: string,
) {
  const path = yield* Path.Path;
  if (isUncPath(claims.canonicalFile) || decodedPath !== path.basename(claims.canonicalFile)) {
    return null;
  }
  const fileSystem = yield* FileSystem.FileSystem;
  // Reject symlink swaps at the exact issued path and require canonical identity
  // to stay bound to the originally authorized file.
  const isSymlink = Option.isSome(
    yield* fileSystem.readLink(claims.canonicalFile).pipe(Effect.option),
  );
  if (isSymlink) return null;
  const liveCanonicalFile = yield* fileSystem
    .realPath(claims.canonicalFile)
    .pipe(Effect.orElseSucceed(() => null));
  if (
    liveCanonicalFile === null ||
    isUncPath(liveCanonicalFile) ||
    normalizeContainmentPath(liveCanonicalFile) !== normalizeContainmentPath(claims.canonicalFile)
  ) {
    return null;
  }
  const sensitiveOptions = yield* resolveSensitiveHostOptions();
  if (
    hasGitMetadataSegment(liveCanonicalFile) ||
    isHardDeniedSensitiveHostPath(liveCanonicalFile, sensitiveOptions)
  ) {
    return null;
  }
  const info = yield* fileSystem.stat(liveCanonicalFile).pipe(Effect.orElseSucceed(() => null));
  return info?.type === "File"
    ? resolvedAsset({ kind: "file", path: liveCanonicalFile, fileViewer: true })
    : null;
});

const resolveThreadDirTreeAsset = Effect.fn("AssetAccess.resolveThreadDirTreeAsset")(function* (
  claims: Extract<AssetClaims, { readonly kind: "thread-dir-tree" }>,
  token: string,
  decodedPath: string,
) {
  const path = yield* Path.Path;
  if (isUncPath(claims.canonicalDir)) return null;
  const rootName = path.basename(claims.canonicalDir) || "folder";
  const trimmedPath = decodedPath.replace(/\/+$/u, "");
  if (trimmedPath !== rootName && !trimmedPath.startsWith(`${rootName}/`)) {
    return null;
  }
  const subPath = trimmedPath === rootName ? "" : trimmedPath.slice(rootName.length + 1);
  const segments = subPath.length === 0 ? [] : subPath.split(/[\\/]/u);
  if (
    subPath.includes("\0") ||
    segments.some(
      (segment) =>
        segment === "" || segment === "." || segment === ".." || isHiddenEnvSegment(segment),
    ) ||
    hasGitMetadataSegment(subPath)
  ) {
    return null;
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const sensitiveOptions = yield* resolveSensitiveHostOptions();
  // Reject symlink swaps on the capability root itself and refuse broad roots
  // even if an older signed token is replayed.
  const rootIsSymlink = Option.isSome(
    yield* fileSystem.readLink(claims.canonicalDir).pipe(Effect.option),
  );
  if (rootIsSymlink) return null;
  const liveCanonicalDir = yield* fileSystem
    .realPath(claims.canonicalDir)
    .pipe(Effect.orElseSucceed(() => null));
  if (
    liveCanonicalDir === null ||
    isUncPath(liveCanonicalDir) ||
    normalizeContainmentPath(liveCanonicalDir) !== normalizeContainmentPath(claims.canonicalDir) ||
    isForbiddenWorkspaceRootPath(liveCanonicalDir, sensitiveOptions)
  ) {
    return null;
  }
  const candidate =
    segments.length === 0 ? liveCanonicalDir : path.resolve(liveCanonicalDir, ...segments);
  const canonicalTarget = yield* fileSystem
    .realPath(candidate)
    .pipe(Effect.orElseSucceed(() => null));
  if (canonicalTarget === null || isUncPath(canonicalTarget)) return null;
  if (
    !isPathWithinCanonicalRoot(canonicalTarget, liveCanonicalDir) ||
    hasGitMetadataSegment(canonicalTarget) ||
    hasHiddenEnvSegment(canonicalTarget)
  ) {
    return null;
  }
  if (isHardDeniedSensitiveHostPath(canonicalTarget, sensitiveOptions)) {
    return null;
  }
  const info = yield* fileSystem.stat(canonicalTarget).pipe(Effect.orElseSucceed(() => null));
  if (info?.type === "File") {
    return resolvedAsset({ kind: "file", path: canonicalTarget, fileViewer: true });
  }
  if (info?.type === "Directory") {
    return resolvedAsset({
      kind: "directory",
      path: canonicalTarget,
      rootPath: liveCanonicalDir,
      tokenPrefix: `${ASSET_ROUTE_PREFIX}/${token}/${encodeURIComponent(rootName)}`,
      fileViewer: true,
    });
  }
  return null;
});

const resolveExternalImageExactAsset = Effect.fn("AssetAccess.resolveExternalImageExactAsset")(
  function* (
    claims: Extract<AssetClaims, { readonly kind: "external-image-exact" }>,
    decodedPath: string,
  ) {
    const path = yield* Path.Path;
    if (isUncPath(claims.canonicalFile) || decodedPath !== path.basename(claims.canonicalFile)) {
      return null;
    }
    const fileSystem = yield* FileSystem.FileSystem;
    // Reject symlink swaps and require exact canonical identity so a signed
    // external-image capability can never be redirected to an arbitrary host file.
    const isSymlink = Option.isSome(
      yield* fileSystem.readLink(claims.canonicalFile).pipe(Effect.option),
    );
    if (isSymlink) return null;
    const liveCanonicalFile = yield* fileSystem
      .realPath(claims.canonicalFile)
      .pipe(Effect.orElseSucceed(() => null));
    if (
      liveCanonicalFile === null ||
      isUncPath(liveCanonicalFile) ||
      normalizeContainmentPath(liveCanonicalFile) !== normalizeContainmentPath(claims.canonicalFile)
    ) {
      return null;
    }
    const sensitiveOptions = yield* resolveSensitiveHostOptions();
    if (
      hasGitMetadataSegment(liveCanonicalFile) ||
      isHardDeniedSensitiveHostPath(liveCanonicalFile, sensitiveOptions)
    ) {
      return null;
    }
    const extension = path.extname(liveCanonicalFile).toLowerCase();
    const validity = yield* workspaceRasterImageValidity(liveCanonicalFile, extension, {
      requireRaster: true,
    }).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Failed to revalidate external image asset.", {
          path: liveCanonicalFile,
          cause,
        }),
      ),
      Effect.orElseSucceed((): WorkspaceRasterValidity => ({ valid: false })),
    );
    return validity.valid
      ? resolvedAsset({
          kind: "file",
          path: liveCanonicalFile,
          ...(validity.contentType ? { contentType: validity.contentType } : {}),
        })
      : null;
  },
);

const resolveWorkspaceFileExactAsset = Effect.fn("AssetAccess.resolveWorkspaceFileExactAsset")(
  function* (
    claims: Extract<AssetClaims, { readonly kind: "workspace-file-exact" }>,
    decodedPath: string,
  ) {
    const path = yield* Path.Path;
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
    return resolvedAsset({
      kind: "file",
      path: exactWorkspaceFile,
      ...(exactContentType ? { contentType: exactContentType } : {}),
    });
  },
);

const resolveWorkspacePreviewAsset = Effect.fn("AssetAccess.resolveWorkspacePreviewAsset")(
  function* (
    claims: Extract<AssetClaims, { readonly kind: "workspace-file" }>,
    decodedPath: string,
  ) {
    const path = yield* Path.Path;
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
      claims.baseRelativePath === "."
        ? decodedPath
        : path.join(claims.baseRelativePath, decodedPath);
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
      ? resolvedAsset({ kind: "file", path: workspaceFile, contentType: mediaContentType })
      : resolvedAsset({ kind: "file", path: workspaceFile });
  },
);

export const resolveAsset = Effect.fn("AssetAccess.resolveAsset")(function* (
  token: string,
  relativePath: string,
) {
  const claims = yield* verifyAssetToken(token);
  if (!claims) return null;

  if (claims.kind === "artifact-revision" || claims.kind === "artifact-icon") {
    return yield* resolveArtifactAsset(claims, relativePath);
  }
  if (claims.kind === "attachment") {
    return yield* resolveAttachmentAsset(claims);
  }
  if (claims.kind === "project-favicon") {
    return yield* resolveProjectFaviconAsset(claims);
  }

  const decodedPath = decodeRelativePath(relativePath);
  if (decodedPath === null) return null;

  switch (claims.kind) {
    case "thread-file-exact":
      return yield* resolveThreadFileExactAsset(claims, decodedPath);
    case "thread-dir-tree":
      return yield* resolveThreadDirTreeAsset(claims, token, decodedPath);
    case "external-image-exact":
      return yield* resolveExternalImageExactAsset(claims, decodedPath);
    case "workspace-file-exact":
      return yield* resolveWorkspaceFileExactAsset(claims, decodedPath);
    case "workspace-file":
      return yield* resolveWorkspacePreviewAsset(claims, decodedPath);
  }
});
