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

import * as ServerConfig from "../config.ts";
import {
  isForbiddenWorkspaceRootPath,
  isHardDeniedSensitiveHostPath,
  isPathWithinCanonicalRoot,
} from "../fileView.ts";
import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import { makeDynamicWorkspaceRootsLoader } from "../ws/workspaceAuthorization.ts";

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

  const canonicalizePath = (value: string) => {
    const resolvedPath = path.resolve(value);
    return fileSystem.realPath(resolvedPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(resolvedPath)
            : Effect.fail(
                new VcsRepositoryDetectionError({
                  operation: "ReviewService.assertWorkspaceBoundCwd.canonicalizePath",
                  cwd: resolvedPath,
                  detail: "Failed to resolve a path while validating the review workspace.",
                  cause,
                }),
              ),
      }),
    );
  };

  const canonicalizePathBestEffort = (value: string) =>
    canonicalizePath(value).pipe(Effect.orElseSucceed(() => path.resolve(value)));

  const [canonicalHomeDir, canonicalStateDir, canonicalBaseDir, workspaceRoot, worktreesRoot] =
    yield* Effect.all([
      canonicalizePathBestEffort(NodeOS.homedir()),
      canonicalizePathBestEffort(config.stateDir),
      canonicalizePathBestEffort(config.baseDir),
      canonicalizePathBestEffort(config.cwd),
      canonicalizePathBestEffort(config.worktreesDir),
    ]);

  const sensitiveOptions = {
    homeDir: canonicalHomeDir,
    stateDir: canonicalStateDir,
    baseDir: canonicalBaseDir,
  };

  const loadDynamicWorkspaceRoots = Option.isSome(projectionSnapshotQueryOption)
    ? makeDynamicWorkspaceRootsLoader({
        projectionSnapshotQuery: projectionSnapshotQueryOption.value,
        canonicalizeRoot: canonicalizePathBestEffort,
        sensitiveHostOptions: sensitiveOptions,
      })
    : null;

  const assertWorkspaceBoundCwd = Effect.fn("ReviewService.assertWorkspaceBoundCwd")(function* (
    cwd: string,
  ) {
    const candidate = yield* canonicalizePath(cwd);

    if (isHardDeniedSensitiveHostPath(candidate, sensitiveOptions)) {
      return yield* new VcsRepositoryDetectionError({
        operation: "ReviewService.getDiffPreview",
        cwd,
        detail: "Review diff preview cwd cannot access protected host or Solla state directories.",
      });
    }

    if (isPathWithinCanonicalRoot(candidate, worktreesRoot)) {
      return;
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
