import * as NodeOS from "node:os";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import * as ServerConfig from "../config.ts";
import {
  isForbiddenWorkspaceRootPath,
  isHardDeniedSensitiveHostPath,
  isPathWithinCanonicalRoot,
} from "../fileView.ts";
import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";

/**
 * Resolves `target` to its canonical real path, walking upward to the deepest
 * existing ancestor when the leaf does not yet exist so symlinked parent paths
 * (e.g. macOS `/var` -> `/private/var` or in-workspace symlinks) are always
 * canonicalized consistently.
 */
export function canonicalizePathBestEffort(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.Effect<string> {
  return Effect.gen(function* () {
    const resolved = path.resolve(target);
    let probe = resolved;
    const tail: string[] = [];
    while (true) {
      const real = yield* fileSystem.realPath(probe).pipe(Effect.option);
      if (Option.isSome(real)) {
        return tail.length === 0 ? real.value : path.join(real.value, ...tail.toReversed());
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        return resolved;
      }
      tail.push(path.basename(probe));
      probe = parent;
    }
  });
}

/**
 * Ancestor-walking canonicalization that walks upward only on `NotFound` and
 * surfaces unexpected `PlatformError` failures (such as invalid NUL bytes or
 * permission errors) via `mapUnexpectedError`.
 */
export function canonicalizePathStrict<E>(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
  mapUnexpectedError: (resolvedPath: string, cause: PlatformError.PlatformError) => E,
): Effect.Effect<string, E> {
  return Effect.gen(function* () {
    const resolved = path.resolve(target);
    let probe = resolved;
    const tail: string[] = [];
    while (true) {
      const result = yield* fileSystem.realPath(probe).pipe(
        Effect.map((real) => ({ _tag: "Found" as const, value: real })),
        Effect.catchTags({
          PlatformError: (cause) =>
            cause.reason._tag === "NotFound"
              ? Effect.succeed({ _tag: "NotFound" as const })
              : Effect.fail(mapUnexpectedError(resolved, cause)),
        }),
      );
      if (result._tag === "Found") {
        return tail.length === 0 ? result.value : path.join(result.value, ...tail.toReversed());
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        return resolved;
      }
      tail.push(path.basename(probe));
      probe = parent;
    }
  });
}

export interface SensitiveHostPathOptions {
  readonly homeDir: string;
  readonly stateDir?: string;
  readonly baseDir?: string;
}

/**
 * Shared cached loader for registered project and thread-worktree roots,
 * using `listAuthorizedWorkspaceRoots` + snapshot-sequence caching and
 * rejecting overly broad/forbidden roots (such as `$HOME` or `/`).
 */
export function makeDynamicWorkspaceRootsLoader(deps: {
  readonly projectionSnapshotQuery: ProjectionSnapshotQuery.ProjectionSnapshotQuery["Service"];
  readonly canonicalizeRoot: (target: string) => Effect.Effect<string>;
  readonly sensitiveHostOptions: SensitiveHostPathOptions;
}): () => Effect.Effect<ReadonlyArray<string>> {
  const { projectionSnapshotQuery, canonicalizeRoot, sensitiveHostOptions } = deps;
  let cachedDynamicRoots: {
    readonly snapshotSequence: number;
    readonly roots: ReadonlyArray<string>;
  } | null = null;

  const filterAllowedRoots = (roots: ReadonlyArray<string>): ReadonlyArray<string> =>
    roots.filter((root) => !isForbiddenWorkspaceRootPath(root, sensitiveHostOptions));

  return () =>
    Effect.gen(function* () {
      if (projectionSnapshotQuery.listAuthorizedWorkspaceRoots) {
        const seqResult = yield* projectionSnapshotQuery
          .getSnapshotSequence()
          .pipe(Effect.orElseSucceed(() => null));
        if (
          seqResult !== null &&
          cachedDynamicRoots !== null &&
          cachedDynamicRoots.snapshotSequence === seqResult.snapshotSequence
        ) {
          return cachedDynamicRoots.roots;
        }
        const loaded = yield* projectionSnapshotQuery
          .listAuthorizedWorkspaceRoots()
          .pipe(Effect.orElseSucceed(() => null));
        if (loaded !== null) {
          const canonicalRoots = yield* Effect.forEach(loaded.roots, canonicalizeRoot, {
            concurrency: 8,
          });
          const allowedRoots = filterAllowedRoots(canonicalRoots);
          cachedDynamicRoots = {
            snapshotSequence: loaded.snapshotSequence,
            roots: allowedRoots,
          };
          return allowedRoots;
        }
      }

      const snapshot = yield* projectionSnapshotQuery
        .getShellSnapshot()
        .pipe(Effect.orElseSucceed(() => null));
      const candidateRoots = new Set<string>();
      if (snapshot !== null) {
        for (const project of snapshot.projects) {
          if (project.workspaceRoot) candidateRoots.add(project.workspaceRoot);
        }
        for (const thread of snapshot.threads) {
          if (thread.worktreePath) candidateRoots.add(thread.worktreePath);
        }
      }
      const canonicalRoots = yield* Effect.forEach([...candidateRoots], canonicalizeRoot, {
        concurrency: 8,
      });
      return filterAllowedRoots(canonicalRoots);
    });
}

export interface WorkspaceAuthorizer {
  readonly canonicalizePathBestEffort: (target: string) => Effect.Effect<string>;
  readonly isSensitiveHostPath: (canonicalPath: string) => boolean;
  readonly loadAuthorizedWorkspaceRoots: () => Effect.Effect<ReadonlyArray<string>>;
  readonly verifyAuthorizedWorkspaceCwd: (
    cwd: string,
  ) => Effect.Effect<{ readonly authorized: boolean; readonly canonicalCwd: string }>;
  readonly canonicalKeybindingsPath: string;
  readonly canonicalLogsDir: string;
}

/**
 * Shared workspace-root & sensitive-path authorizer for WebSocket RPC handlers.
 * Permits canonical registered project roots, active thread worktrees, and
 * Solla's reserved agent/orchestrator/quick-chat/worktree roots while always
 * hard-denying sensitive host credential and Solla state/secret paths.
 */
export const makeWorkspaceAuthorizer = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;

  const canonicalizeBestEffort = (target: string) =>
    canonicalizePathBestEffort(fileSystem, path, target);

  const canonicalHomeDir = yield* canonicalizeBestEffort(NodeOS.homedir());
  const canonicalStateDir = yield* canonicalizeBestEffort(serverConfig.stateDir);
  const canonicalBaseDir = yield* canonicalizeBestEffort(serverConfig.baseDir);
  const canonicalKeybindingsPath = yield* canonicalizeBestEffort(
    serverConfig.keybindingsConfigPath,
  );
  const canonicalLogsDir = yield* canonicalizeBestEffort(path.join(serverConfig.stateDir, "logs"));
  const canonicalReservedRoots = yield* Effect.forEach(
    [
      serverConfig.worktreesDir,
      serverConfig.agentsWorkspaceDir,
      serverConfig.orchestratorWorkspaceDir,
      serverConfig.quickChatWorkspaceDir,
    ],
    canonicalizeBestEffort,
    { concurrency: 4 },
  );

  const sensitiveHostOptions = {
    homeDir: canonicalHomeDir,
    stateDir: canonicalStateDir,
    baseDir: canonicalBaseDir,
  };

  const isSensitiveHostPath = (canonicalPath: string): boolean =>
    isHardDeniedSensitiveHostPath(canonicalPath, sensitiveHostOptions);

  const loadDynamicWorkspaceRoots = makeDynamicWorkspaceRootsLoader({
    projectionSnapshotQuery,
    canonicalizeRoot: canonicalizeBestEffort,
    sensitiveHostOptions,
  });

  const loadAuthorizedWorkspaceRoots = () =>
    loadDynamicWorkspaceRoots().pipe(
      Effect.map((dynamicRoots) => [...dynamicRoots, ...canonicalReservedRoots]),
    );

  const verifyAuthorizedWorkspaceCwd = (cwd: string) =>
    Effect.gen(function* () {
      const canonicalCwd = yield* canonicalizeBestEffort(cwd);
      if (isSensitiveHostPath(canonicalCwd)) {
        return { authorized: false as const, canonicalCwd };
      }
      const canonicalRoots = yield* loadAuthorizedWorkspaceRoots();
      const authorized = canonicalRoots.some((root) =>
        isPathWithinCanonicalRoot(canonicalCwd, root),
      );
      return { authorized, canonicalCwd };
    });

  return {
    canonicalizePathBestEffort: canonicalizeBestEffort,
    isSensitiveHostPath,
    loadAuthorizedWorkspaceRoots,
    verifyAuthorizedWorkspaceCwd,
    canonicalKeybindingsPath,
    canonicalLogsDir,
  } satisfies WorkspaceAuthorizer;
});
