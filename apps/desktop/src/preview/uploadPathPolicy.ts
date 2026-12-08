import {
  hasGitMetadataSegment,
  isHardDeniedSensitiveHostPath,
  isPathWithinCanonicalRoot,
  isUncPath,
} from "@t3tools/shared/fileView";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import type * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { PreviewOperationError } from "./PreviewErrors.ts";

/**
 * Resolves and validates a local file path for desktop CDP upload, rejecting
 * non-absolute paths, non-files, broken symlinks, and sensitive host files
 * (while still permitting files downloaded by the collaborative browser).
 */
export const validateDesktopAutomationUploadPath = Effect.fn(
  "PreviewManager.validateAutomationUploadPath",
)(function* (input: {
  readonly filePath: string;
  readonly tabId: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly environment: Pick<
    DesktopEnvironment.DesktopEnvironment["Service"],
    "homeDirectory" | "baseDir" | "stateDir" | "browserArtifactsDir"
  >;
}) {
  const { filePath, tabId, fileSystem, path, environment } = input;
  if (isUncPath(filePath)) {
    return yield* new PreviewOperationError({
      operation: "automationUpload.validatePath",
      tabId,
      cause: new Error(`Network UNC upload paths are not allowed: ${filePath}`),
    });
  }
  if (hasGitMetadataSegment(filePath)) {
    return yield* new PreviewOperationError({
      operation: "automationUpload.validatePath",
      tabId,
      cause: new Error("Uploading repository metadata (.git) files is not allowed."),
    });
  }
  if (!path.isAbsolute(filePath)) {
    return yield* new PreviewOperationError({
      operation: "automationUpload.validatePath",
      tabId,
      cause: new Error(`Upload path must be absolute: ${filePath}`),
    });
  }
  const canonicalPath = yield* fileSystem.realPath(filePath).pipe(
    Effect.mapError(
      (cause) =>
        new PreviewOperationError({
          operation: "automationUpload.realPath",
          tabId,
          cause,
        }),
    ),
  );
  if (isUncPath(canonicalPath)) {
    return yield* new PreviewOperationError({
      operation: "automationUpload.validatePath",
      tabId,
      cause: new Error(`Network UNC upload paths are not allowed: ${filePath}`),
    });
  }
  const stat = yield* fileSystem.stat(canonicalPath).pipe(
    Effect.mapError(
      (cause) =>
        new PreviewOperationError({
          operation: "automationUpload.statPath",
          tabId,
          cause,
        }),
    ),
  );
  if (stat.type !== "File") {
    return yield* new PreviewOperationError({
      operation: "automationUpload.validatePath",
      tabId,
      cause: new Error(`Upload path is not a regular file: ${filePath}`),
    });
  }
  if (hasGitMetadataSegment(canonicalPath)) {
    return yield* new PreviewOperationError({
      operation: "automationUpload.validatePath",
      tabId,
      cause: new Error("Uploading repository metadata (.git) files is not allowed."),
    });
  }
  const [canonicalHomeDir, canonicalBaseDir, canonicalStateDir] = yield* Effect.all([
    fileSystem
      .realPath(environment.homeDirectory)
      .pipe(Effect.orElseSucceed(() => environment.homeDirectory)),
    fileSystem.realPath(environment.baseDir).pipe(Effect.orElseSucceed(() => environment.baseDir)),
    fileSystem
      .realPath(environment.stateDir)
      .pipe(Effect.orElseSucceed(() => environment.stateDir)),
  ]);
  const downloadsDir = environment.browserArtifactsDir
    ? path.join(environment.browserArtifactsDir, "downloads")
    : undefined;
  const canonicalDownloadsDir =
    downloadsDir !== undefined
      ? yield* fileSystem.realPath(downloadsDir).pipe(Effect.orElseSucceed(() => downloadsDir))
      : undefined;
  const inBrowserDownloads =
    canonicalDownloadsDir !== undefined &&
    isPathWithinCanonicalRoot(canonicalPath, canonicalDownloadsDir, { caseInsensitive: true });
  if (
    !inBrowserDownloads &&
    isHardDeniedSensitiveHostPath(canonicalPath, {
      homeDir: canonicalHomeDir,
      baseDir: canonicalBaseDir,
      stateDir: canonicalStateDir,
    })
  ) {
    return yield* new PreviewOperationError({
      operation: "automationUpload.validatePath",
      tabId,
      cause: new Error("Uploading sensitive system or credential files is not allowed."),
    });
  }
  return canonicalPath;
});
