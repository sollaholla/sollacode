import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { ExternalLauncherEditorSpawnError } from "@t3tools/contracts";

import { ServerConfig } from "../config.ts";
import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { makeWorkspaceAuthorizer } from "./workspaceAuthorization.ts";
import { authorizeEditorLaunchTarget } from "./workspace/projectFilesystemHandlers.ts";

describe("makeWorkspaceAuthorizer", () => {
  it.effect(
    "uses lightweight listAuthorizedWorkspaceRoots and caches canonical roots per snapshot sequence without calling getShellSnapshot",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootA = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-auth-a-" });
        const rootB = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-auth-b-" });
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-auth-out-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-auth-base-" });

        let sequence = 1;
        let currentRoots: ReadonlyArray<string> = [rootA];
        let shellSnapshotCalls = 0;
        let listRootsCalls = 0;

        const projectionLayer = Layer.mock(ProjectionSnapshotQuery.ProjectionSnapshotQuery)({
          getShellSnapshot: () =>
            Effect.sync(() => {
              shellSnapshotCalls += 1;
              return {
                snapshotSequence: sequence,
                projects: [],
                threads: [],
                updatedAt: "2026-01-01T00:00:00.000Z",
              };
            }),
          getSnapshotSequence: () => Effect.sync(() => ({ snapshotSequence: sequence })),
          listAuthorizedWorkspaceRoots: () =>
            Effect.sync(() => {
              listRootsCalls += 1;
              return { snapshotSequence: sequence, roots: currentRoots };
            }),
        });

        const layer = Layer.mergeAll(ServerConfig.layerTest(rootA, baseDir), projectionLayer).pipe(
          Layer.provideMerge(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const authorizer = yield* makeWorkspaceAuthorizer;

          const first = yield* authorizer.verifyAuthorizedWorkspaceCwd(path.join(rootA, "src"));
          assert.isTrue(first.authorized);

          const second = yield* authorizer.verifyAuthorizedWorkspaceCwd(rootA);
          assert.isTrue(second.authorized);
          assert.strictEqual(listRootsCalls, 1);
          assert.strictEqual(shellSnapshotCalls, 0);

          const beforeUpdate = yield* authorizer.verifyAuthorizedWorkspaceCwd(rootB);
          assert.isFalse(beforeUpdate.authorized);
          assert.strictEqual(listRootsCalls, 1);

          // Advance projection sequence with a new registered project root.
          sequence = 2;
          currentRoots = [rootA, rootB];
          const afterUpdate = yield* authorizer.verifyAuthorizedWorkspaceCwd(rootB);
          assert.isTrue(afterUpdate.authorized);
          assert.strictEqual(listRootsCalls, 2);
          assert.strictEqual(shellSnapshotCalls, 0);

          const outsideCheck = yield* authorizer.verifyAuthorizedWorkspaceCwd(outside);
          assert.isFalse(outsideCheck.authorized);

          // .git metadata directories (direct, nested, NTFS-aliased, or symlinked) inside an
          // authorized workspace must never be authorized as a cwd.
          const gitDir = path.join(rootA, ".git");
          const gitHooks = path.join(gitDir, "hooks");
          const symlinkToGit = path.join(rootA, "git-link");
          yield* fs.makeDirectory(gitHooks, { recursive: true });
          yield* fs.symlink(gitDir, symlinkToGit);
          for (const gitCandidate of [gitDir, gitHooks, path.join(rootA, ".git."), symlinkToGit]) {
            const gitCheck = yield* authorizer.verifyAuthorizedWorkspaceCwd(gitCandidate);
            assert.isFalse(gitCheck.authorized);
          }

          // `authorizeEditorLaunchTarget` must reject symlinks pointing into `.git`
          // AFTER canonicalization while still allowing normal workspace files.
          const gitConfig = path.join(gitDir, "config");
          const symlinkToGitConfig = path.join(rootA, "not-git-config.txt");
          const normalFile = path.join(rootA, "index.ts");
          yield* fs.writeFileString(gitConfig, "[core]\n");
          yield* fs.writeFileString(normalFile, "export const ok = true;\n");
          yield* fs.symlink(gitConfig, symlinkToGitConfig);

          const allowedTarget = yield* authorizeEditorLaunchTarget({
            rawTarget: normalFile,
            editor: "cursor",
            platform: "darwin",
            workspaceAuth: authorizer,
          });
          assert.strictEqual(
            allowedTarget,
            yield* authorizer.canonicalizePathBestEffort(normalFile),
          );

          for (const blockedTarget of [
            gitConfig,
            symlinkToGitConfig,
            path.join(symlinkToGit, "config"),
          ]) {
            const error = yield* authorizeEditorLaunchTarget({
              rawTarget: blockedTarget,
              editor: "cursor",
              platform: "darwin",
              workspaceAuth: authorizer,
            }).pipe(Effect.flip);
            assert.instanceOf(error, ExternalLauncherEditorSpawnError);
          }
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("authorizes the folder a project uses for its worktrees, but not one it left", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-auth-project-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-auth-base-" });
      const drive = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-auth-drive-" });
      const current = path.join(drive, "current");
      const former = path.join(drive, "former");
      yield* fs.makeDirectory(current);
      yield* fs.makeDirectory(former);
      const projectionLayer = Layer.mock(ProjectionSnapshotQuery.ProjectionSnapshotQuery)({
        getSnapshotSequence: () => Effect.succeed({ snapshotSequence: 1 }),
        listAuthorizedWorkspaceRoots: () => Effect.succeed({ snapshotSequence: 1, roots: [root] }),
        listProjectWorktreeFolders: () =>
          Effect.succeed([
            { worktreesDir: current, formerWorktreesDirs: [former] },
            // Saved before the rules changed, or edited by hand.
            { worktreesDir: "/", formerWorktreesDirs: [] },
          ]),
      });
      yield* Effect.gen(function* () {
        const authorizer = yield* makeWorkspaceAuthorizer;
        const authorized = (cwd: string) =>
          authorizer
            .verifyAuthorizedWorkspaceCwd(cwd)
            .pipe(Effect.map((result) => result.authorized));
        assert.isTrue(yield* authorized(path.join(current, "acme", "vibe-item")));
        assert.isFalse(yield* authorized(path.join(former, "acme", "vibe-item")));
        assert.isFalse(yield* authorized(drive));
      }).pipe(
        Effect.provide(
          Layer.mergeAll(ServerConfig.layerTest(root, baseDir), projectionLayer).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
