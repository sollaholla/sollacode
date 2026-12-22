import * as NodeOS from "node:os";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { hasGitMetadataSegment, isUncPath } from "@t3tools/shared/fileView";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as ServerConfig from "../config.ts";
import {
  isForbiddenWorkspaceRootPath,
  isHardDeniedSensitiveHostPath,
  isPathWithinCanonicalRoot,
} from "../fileView.ts";
import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { canonicalizePathBestEffort, canonicalizePathStrict } from "../pathSecurity.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { allManagedWorktreesDirs, resolveBackupWorktreesDir } from "../vibe/vibeStorage.ts";

export { canonicalizePathBestEffort, canonicalizePathStrict };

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

/**
 * Loads the worktree folders the owner configured besides the default one: the
 * app-wide backup folder and each Vibe project's own folder. Folders a project
 * no longer uses are left out; their live worktrees are authorized by thread.
 */
export function makeConfiguredWorktreesRootsLoader(deps: {
  readonly projectionSnapshotQuery:
    | ProjectionSnapshotQuery.ProjectionSnapshotQuery["Service"]
    | undefined;
  readonly serverSettings: ServerSettingsService["Service"] | undefined;
  readonly platform: NodeJS.Platform | undefined;
  readonly primaryWorktreesDir: string;
  readonly canonicalizeRoot: (target: string) => Effect.Effect<string>;
  readonly sensitiveHostOptions: SensitiveHostPathOptions;
}): () => Effect.Effect<ReadonlyArray<string>> {
  const { sensitiveHostOptions } = deps;
  const options = {
    ...sensitiveHostOptions,
    ...(deps.platform ? { platform: deps.platform } : {}),
  };
  const loadBackup = deps.serverSettings
    ? deps.serverSettings.getSettings.pipe(
        Effect.map((settings) =>
          resolveBackupWorktreesDir(settings.backupWorktreesDir, {
            ...options,
            primaryWorktreesDir: deps.primaryWorktreesDir,
          }),
        ),
        Effect.orElseSucceed(() => null),
      )
    : Effect.succeed(null);
  // Folders that cannot be read are not authorized.
  const loadProjects = Effect.suspend(
    () => deps.projectionSnapshotQuery?.listProjectWorktreeFolders?.() ?? Effect.succeed([]),
  ).pipe(
    Effect.map((folders) =>
      folders.map((folder) => ({ worktreesDir: folder.worktreesDir, formerWorktreesDirs: [] })),
    ),
    Effect.catchCause(() => Effect.succeed([])),
  );
  return () =>
    Effect.all([loadBackup, loadProjects]).pipe(
      Effect.map(([backup, projects]) =>
        allManagedWorktreesDirs(deps.primaryWorktreesDir, backup, projects, options).slice(1),
      ),
      Effect.flatMap(Effect.forEach((root) => deps.canonicalizeRoot(root))),
      Effect.map((roots) =>
        roots.filter((root) => !isForbiddenWorkspaceRootPath(root, sensitiveHostOptions)),
      ),
    );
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
  const serverSettingsOption = yield* Effect.serviceOption(ServerSettingsService);
  const hostPlatformOption = yield* Effect.serviceOption(HostProcessPlatform);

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

  const loadConfiguredWorktreesRoots = makeConfiguredWorktreesRootsLoader({
    projectionSnapshotQuery,
    serverSettings: Option.getOrUndefined(serverSettingsOption),
    platform: Option.getOrUndefined(hostPlatformOption),
    primaryWorktreesDir: serverConfig.worktreesDir,
    canonicalizeRoot: canonicalizeBestEffort,
    sensitiveHostOptions,
  });

  const loadAuthorizedWorkspaceRoots = () =>
    Effect.all([loadDynamicWorkspaceRoots(), loadConfiguredWorktreesRoots()]).pipe(
      Effect.map(([dynamicRoots, worktreesRoots]) => [
        ...dynamicRoots,
        ...canonicalReservedRoots,
        ...worktreesRoots,
      ]),
    );

  const verifyAuthorizedWorkspaceCwd = (cwd: string) =>
    Effect.gen(function* () {
      if (isUncPath(cwd) || hasGitMetadataSegment(cwd)) {
        return { authorized: false as const, canonicalCwd: cwd };
      }
      const canonicalCwd = yield* canonicalizeBestEffort(cwd);
      if (
        isUncPath(canonicalCwd) ||
        hasGitMetadataSegment(canonicalCwd) ||
        isSensitiveHostPath(canonicalCwd)
      ) {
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
