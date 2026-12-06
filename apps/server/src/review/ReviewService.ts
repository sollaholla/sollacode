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
import { isForbiddenWorkspaceRootPath, isHardDeniedSensitiveHostPath } from "../fileView.ts";
import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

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

  const isWithinRoot = (candidate: string, root: string) => {
    const relative = path.relative(root, candidate);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  };

  const assertWorkspaceBoundCwd = Effect.fn("ReviewService.assertWorkspaceBoundCwd")(function* (
    cwd: string,
  ) {
    const [
      candidate,
      workspaceRoot,
      worktreesRoot,
      canonicalHomeDir,
      canonicalStateDir,
      canonicalBaseDir,
    ] = yield* Effect.all([
      canonicalizePath(cwd),
      canonicalizePath(config.cwd),
      canonicalizePath(config.worktreesDir),
      canonicalizePath(NodeOS.homedir()),
      canonicalizePath(config.stateDir),
      canonicalizePath(config.baseDir),
    ]);

    const sensitiveOptions = {
      homeDir: canonicalHomeDir,
      stateDir: canonicalStateDir,
      baseDir: canonicalBaseDir,
    };

    if (isHardDeniedSensitiveHostPath(candidate, sensitiveOptions)) {
      return yield* new VcsRepositoryDetectionError({
        operation: "ReviewService.getDiffPreview",
        cwd,
        detail: "Review diff preview cwd cannot access protected host or Solla state directories.",
      });
    }

    if (isWithinRoot(candidate, worktreesRoot)) {
      return;
    }

    if (
      !isForbiddenWorkspaceRootPath(workspaceRoot, sensitiveOptions) &&
      isWithinRoot(candidate, workspaceRoot)
    ) {
      return;
    }

    if (Option.isSome(projectionSnapshotQueryOption)) {
      const snapshot = yield* projectionSnapshotQueryOption.value
        .getShellSnapshot()
        .pipe(Effect.orElseSucceed(() => null));
      if (snapshot !== null) {
        const dynamicRoots = new Set<string>();
        for (const project of snapshot.projects) {
          if (project.workspaceRoot) dynamicRoots.add(project.workspaceRoot);
        }
        for (const thread of snapshot.threads) {
          if (thread.worktreePath) dynamicRoots.add(thread.worktreePath);
        }
        const canonicalRoots = yield* Effect.forEach(
          [...dynamicRoots],
          (root) => canonicalizePath(root).pipe(Effect.orElseSucceed(() => path.resolve(root))),
          { concurrency: 8 },
        );
        if (canonicalRoots.some((root) => isWithinRoot(candidate, root))) {
          return;
        }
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
