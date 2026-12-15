import * as NodeOS from "node:os";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  VcsRepositoryDetectionError,
  VcsUnsupportedOperationError,
  type ReviewDiffPreviewError,
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewResult,
} from "@t3tools/contracts";

import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as ServerConfig from "../config.ts";
import {
  hasGitMetadataSegment,
  isForbiddenWorkspaceRootPath,
  isHardDeniedSensitiveHostPath,
  isPathWithinCanonicalRoot,
  isUncPath,
} from "../fileView.ts";
import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import { resolveBackupWorktreesDir } from "../vibe/vibeStorage.ts";
import {
  canonicalizePathBestEffort,
  canonicalizePathStrict,
  makeDynamicWorkspaceRootsLoader,
} from "../ws/workspaceAuthorization.ts";

export class ReviewService extends Context.Service<
  ReviewService,
  {
    readonly getDiffPreview: (
      input: ReviewDiffPreviewInput,
    ) => Effect.Effect<ReviewDiffPreviewResult, ReviewDiffPreviewError>;
  }
>()("t3/review/ReviewService") {}

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcsRegistry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const projectionSnapshotQueryOption = yield* Effect.serviceOption(
    ProjectionSnapshotQuery.ProjectionSnapshotQuery,
  );
  const serverSettingsOption = yield* Effect.serviceOption(ServerSettingsService);
  const hostPlatformOption = yield* Effect.serviceOption(HostProcessPlatform);

  const canonicalizePath = (value: string) =>
    canonicalizePathStrict(
      fileSystem,
      path,
      value,
      (resolvedPath, cause) =>
        new VcsRepositoryDetectionError({
          operation: "ReviewService.assertWorkspaceBoundCwd.canonicalizePath",
          cwd: resolvedPath,
          detail: "Failed to resolve a path while validating the review workspace.",
          cause,
        }),
    );

  const canonicalizeBestEffort = (value: string) =>
    canonicalizePathBestEffort(fileSystem, path, value);

  const [canonicalHomeDir, canonicalStateDir, canonicalBaseDir, workspaceRoot, worktreesRoot] =
    yield* Effect.all([
      canonicalizeBestEffort(NodeOS.homedir()),
      canonicalizeBestEffort(config.stateDir),
      canonicalizeBestEffort(config.baseDir),
      canonicalizeBestEffort(config.cwd),
      canonicalizeBestEffort(config.worktreesDir),
    ]);

  const sensitiveOptions = {
    homeDir: canonicalHomeDir,
    stateDir: canonicalStateDir,
    baseDir: canonicalBaseDir,
  };

  const loadDynamicWorkspaceRoots = Option.isSome(projectionSnapshotQueryOption)
    ? makeDynamicWorkspaceRootsLoader({
        projectionSnapshotQuery: projectionSnapshotQueryOption.value,
        canonicalizeRoot: canonicalizeBestEffort,
        sensitiveHostOptions: sensitiveOptions,
      })
    : null;

  const assertWorkspaceBoundCwd = Effect.fn("ReviewService.assertWorkspaceBoundCwd")(function* (
    cwd: string,
  ) {
    if (isUncPath(cwd) || hasGitMetadataSegment(cwd)) {
      return yield* new VcsRepositoryDetectionError({
        operation: "ReviewService.getDiffPreview",
        cwd,
        detail: "Review diff preview cwd cannot access protected host or Solla state directories.",
      });
    }
    const candidate = yield* canonicalizePath(cwd);

    if (
      isUncPath(candidate) ||
      hasGitMetadataSegment(candidate) ||
      isHardDeniedSensitiveHostPath(candidate, sensitiveOptions)
    ) {
      return yield* new VcsRepositoryDetectionError({
        operation: "ReviewService.getDiffPreview",
        cwd,
        detail: "Review diff preview cwd cannot access protected host or Solla state directories.",
      });
    }

    if (isPathWithinCanonicalRoot(candidate, worktreesRoot)) {
      return;
    }

    if (Option.isSome(serverSettingsOption)) {
      const backupRoot = yield* serverSettingsOption.value.getSettings.pipe(
        Effect.flatMap((settings) => {
          const resolved = resolveBackupWorktreesDir(settings.backupWorktreesDir, {
            homeDir: canonicalHomeDir,
            primaryWorktreesDir: config.worktreesDir,
            stateDir: canonicalStateDir,
            baseDir: canonicalBaseDir,
            ...(Option.isSome(hostPlatformOption) ? { platform: hostPlatformOption.value } : {}),
          });
          if (!resolved) return Effect.succeed<string | null>(null);
          return canonicalizeBestEffort(resolved).pipe(
            Effect.map((canonical) =>
              isForbiddenWorkspaceRootPath(canonical, sensitiveOptions) ? null : canonical,
            ),
          );
        }),
        Effect.orElseSucceed(() => null),
      );
      if (backupRoot && isPathWithinCanonicalRoot(candidate, backupRoot)) {
        return;
      }
    }

    if (
      !isForbiddenWorkspaceRootPath(workspaceRoot, sensitiveOptions) &&
      isPathWithinCanonicalRoot(candidate, workspaceRoot)
    ) {
      return;
    }

    if (loadDynamicWorkspaceRoots !== null) {
      const dynamicRoots = yield* loadDynamicWorkspaceRoots();
      if (dynamicRoots.some((root) => isPathWithinCanonicalRoot(candidate, root))) {
        return;
      }
    }

    return yield* new VcsRepositoryDetectionError({
      operation: "ReviewService.getDiffPreview",
      cwd,
      detail: "Review diff preview cwd must stay within the configured workspace root.",
    });
  });

  const getDiffPreview: ReviewService["Service"]["getDiffPreview"] = Effect.fn(
    "ReviewService.getDiffPreview",
  )(function* (input) {
    yield* assertWorkspaceBoundCwd(input.cwd);

    const handle = yield* vcsRegistry.detect({ cwd: input.cwd, requestedKind: "auto" });
    if (!handle) {
      return {
        cwd: input.cwd,
        generatedAt: yield* DateTime.now,
        sources: [],
      };
    }

    const getDriverDiffPreview = handle.driver.getDiffPreview;
    if (!getDriverDiffPreview) {
      if (handle.kind === "git") {
        return yield* git.getReviewDiffPreview(input);
      }
      return yield* new VcsUnsupportedOperationError({
        operation: "ReviewService.getDiffPreview",
        kind: handle.kind,
        detail: `The ${handle.kind} VCS driver does not support review diff previews.`,
      });
    }

    return yield* getDriverDiffPreview(input);
  });

  return ReviewService.of({
    getDiffPreview,
  });
});

export const layer = Layer.effect(ReviewService, make);
