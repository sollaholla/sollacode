import * as NodeOS from "node:os";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import { ServerConfig } from "../config.ts";
import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as ReviewService from "./ReviewService.ts";

function makeLayer(input: {
  readonly workspaceRoot: string;
  readonly baseDir: string;
  readonly detectCalls?: Array<{ readonly cwd: string }>;
  readonly authorizedDynamicRoots?: ReadonlyArray<string>;
  readonly projectWorktreesDir?: string;
}) {
  const baseLayer = ReviewService.layer.pipe(
    Layer.provide(
      Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
        get: () => Effect.die("unexpected VCS registry get"),
        resolve: () => Effect.die("unexpected VCS registry resolve"),
        detect: (request) =>
          Effect.sync(() => {
            input.detectCalls?.push({ cwd: request.cwd });
            return null;
          }),
      }),
    ),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(ServerConfig.layerTest(input.workspaceRoot, input.baseDir)),
  );
  if (input.authorizedDynamicRoots === undefined) {
    return baseLayer.pipe(Layer.provideMerge(NodeServices.layer));
  }
  const dynamicRoots = input.authorizedDynamicRoots;
  return baseLayer.pipe(
    Layer.provide(
      Layer.succeed(ProjectionSnapshotQuery.ProjectionSnapshotQuery, {
        getSnapshotSequence: () => Effect.succeed({ snapshotSequence: 1 }),
        listAuthorizedWorkspaceRoots: () =>
          Effect.succeed({ snapshotSequence: 1, roots: dynamicRoots }),
        listProjectWorktreeFolders: () =>
          Effect.succeed([
            { worktreesDir: input.projectWorktreesDir ?? null, formerWorktreesDirs: [] },
          ]),
      } as never),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
}

describe("ReviewService", () => {
  it.effect("rejects diff preview cwd outside the configured workspace roots", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const outsideRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-outside-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const detectCalls: Array<{ readonly cwd: string }> = [];

      const error = yield* Effect.gen(function* () {
        const review = yield* ReviewService.ReviewService;
        return yield* review.getDiffPreview({ cwd: outsideRoot }).pipe(Effect.flip);
      }).pipe(Effect.provide(makeLayer({ workspaceRoot, baseDir, detectCalls })));

      assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
      assert.strictEqual(error.operation, "ReviewService.getDiffPreview");
      assert.match(
        "detail" in error ? error.detail : "",
        /must stay within the configured workspace root/,
      );
      assert.deepStrictEqual(detectCalls, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows diff preview cwd inside the configured workspace root", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const detectCalls: Array<{ readonly cwd: string }> = [];

      const result = yield* Effect.gen(function* () {
        const review = yield* ReviewService.ReviewService;
        return yield* review.getDiffPreview({ cwd: workspaceRoot });
      }).pipe(Effect.provide(makeLayer({ workspaceRoot, baseDir, detectCalls })));

      assert.strictEqual(result.cwd, workspaceRoot);
      assert.deepStrictEqual(result.sources, []);
      assert.deepStrictEqual(detectCalls, [{ cwd: workspaceRoot }]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves unexpected path-resolution failures", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const invalidCwd = `${workspaceRoot}\0invalid`;
      const detectCalls: Array<{ readonly cwd: string }> = [];

      const error = yield* Effect.gen(function* () {
        const review = yield* ReviewService.ReviewService;
        return yield* review.getDiffPreview({ cwd: invalidCwd }).pipe(Effect.flip);
      }).pipe(Effect.provide(makeLayer({ workspaceRoot, baseDir, detectCalls })));

      assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
      if (error._tag !== "VcsRepositoryDetectionError") return;
      assert.strictEqual(error.operation, "ReviewService.assertWorkspaceBoundCwd.canonicalizePath");
      assert.strictEqual(error.cwd, invalidCwd);
      assert.match(error.detail, /Failed to resolve a path/);
      assert.instanceOf(error.cause, PlatformError.PlatformError);
      assert.deepStrictEqual(detectCalls, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects sensitive host directories even when config.cwd is broad", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-sensitive-base-" });
      const detectCalls: Array<{ readonly cwd: string }> = [];
      const sshDir = path.join(NodeOS.homedir(), ".ssh");

      const error = yield* Effect.gen(function* () {
        const review = yield* ReviewService.ReviewService;
        return yield* review.getDiffPreview({ cwd: sshDir }).pipe(Effect.flip);
      }).pipe(Effect.provide(makeLayer({ workspaceRoot: NodeOS.homedir(), baseDir, detectCalls })));

      assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
      assert.deepStrictEqual(detectCalls, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows diff previews in a project's own worktree folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const projectWorktreesDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-own-" });
      const cwd = path.join(projectWorktreesDir, "acme", "vibe-item");
      yield* fs.makeDirectory(cwd, { recursive: true });
      const detectCalls: Array<{ readonly cwd: string }> = [];

      const result = yield* Effect.gen(function* () {
        const review = yield* ReviewService.ReviewService;
        return yield* review.getDiffPreview({ cwd });
      }).pipe(
        Effect.provide(
          makeLayer({
            workspaceRoot,
            baseDir,
            detectCalls,
            authorizedDynamicRoots: [],
            projectWorktreesDir,
          }),
        ),
      );
      assert.strictEqual(result.cwd, cwd);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows a valid workspace subdirectory whose name begins with '..'", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-dotdot-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-dotdot-base-" });
      const nestedDir = path.join(workspaceRoot, "..cache");
      yield* fs.makeDirectory(nestedDir, { recursive: true });
      const detectCalls: Array<{ readonly cwd: string }> = [];

      const result = yield* Effect.gen(function* () {
        const review = yield* ReviewService.ReviewService;
        return yield* review.getDiffPreview({ cwd: nestedDir });
      }).pipe(Effect.provide(makeLayer({ workspaceRoot, baseDir, detectCalls })));

      assert.strictEqual(result.cwd, nestedDir);
      assert.deepStrictEqual(detectCalls, [{ cwd: nestedDir }]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "ignores forbidden persisted dynamic workspace roots such as the user home directory",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-forbidden-" });
        const outsideRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-outside-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-forbidden-base-" });
        const detectCalls: Array<{ readonly cwd: string }> = [];

        const error = yield* Effect.gen(function* () {
          const review = yield* ReviewService.ReviewService;
          return yield* review.getDiffPreview({ cwd: outsideRoot }).pipe(Effect.flip);
        }).pipe(
          Effect.provide(
            makeLayer({
              workspaceRoot,
              baseDir,
              detectCalls,
              authorizedDynamicRoots: [NodeOS.homedir(), "/"],
            }),
          ),
        );

        assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
        assert.deepStrictEqual(detectCalls, []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "accepts worktrees created after service startup when worktreesDir lives under a symlinked parent",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-symlink-wt-" });
        const realBase = path.join(sandbox, "real-base");
        const symlinkBase = path.join(sandbox, "link-base");
        yield* fs.makeDirectory(realBase, { recursive: true });
        yield* fs.symlink(realBase, symlinkBase);
        const workspaceRoot = path.join(sandbox, "workspace");
        yield* fs.makeDirectory(workspaceRoot, { recursive: true });
        const detectCalls: Array<{ readonly cwd: string }> = [];

        // Construct ReviewService BEFORE `link-base/worktrees` exists on disk.
        yield* Effect.gen(function* () {
          const review = yield* ReviewService.ReviewService;
          const worktreeCwd = path.join(realBase, "worktrees", "repo", "feat");
          yield* fs.makeDirectory(worktreeCwd, { recursive: true });
          const result = yield* review.getDiffPreview({ cwd: worktreeCwd });
          assert.strictEqual(result.cwd, worktreeCwd);
          assert.deepStrictEqual(detectCalls, [{ cwd: worktreeCwd }]);
        }).pipe(Effect.provide(makeLayer({ workspaceRoot, baseDir: symlinkBase, detectCalls })));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects non-existent paths beneath an in-workspace symlink pointing outside the workspace",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-symlink-esc-" });
        const workspaceRoot = path.join(sandbox, "workspace");
        const outsideRoot = path.join(sandbox, "outside");
        const baseDir = path.join(sandbox, "base");
        yield* fs.makeDirectory(workspaceRoot, { recursive: true });
        yield* fs.makeDirectory(outsideRoot, { recursive: true });
        yield* fs.makeDirectory(baseDir, { recursive: true });
        yield* fs.symlink(outsideRoot, path.join(workspaceRoot, "escape-link"));
        const detectCalls: Array<{ readonly cwd: string }> = [];

        const error = yield* Effect.gen(function* () {
          const review = yield* ReviewService.ReviewService;
          return yield* review
            .getDiffPreview({ cwd: path.join(workspaceRoot, "escape-link", "missing-subdir") })
            .pipe(Effect.flip);
        }).pipe(Effect.provide(makeLayer({ workspaceRoot, baseDir, detectCalls })));

        assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
        assert.deepStrictEqual(detectCalls, []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects UNC diff preview cwd without probing realPath or VCS detection", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-unc-ws-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-unc-base-" });
      const detectCalls: Array<{ readonly cwd: string }> = [];
      const uncInputs = [
        "\\\\attacker.example\\share\\repo",
        "//attacker.example/share/repo",
        "\\/attacker.example\\share\\repo",
        "/\\attacker.example/share/repo",
      ];
      const realPathUncCalls: Array<string> = [];
      const spyLayer = makeLayer({ workspaceRoot, baseDir, detectCalls }).pipe(
        Layer.provide(
          Layer.succeed(FileSystem.FileSystem, {
            ...fs,
            realPath: (target) => {
              if (uncInputs.includes(target)) {
                realPathUncCalls.push(target);
              }
              return fs.realPath(target);
            },
          }),
        ),
      );

      for (const uncCwd of uncInputs) {
        const error = yield* Effect.gen(function* () {
          const review = yield* ReviewService.ReviewService;
          return yield* review.getDiffPreview({ cwd: uncCwd }).pipe(Effect.flip);
        }).pipe(Effect.provide(spyLayer));

        assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
      }
      assert.deepStrictEqual(realPathUncCalls, []);
      assert.deepStrictEqual(detectCalls, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects .git-rooted and symlinked-.git diff preview cwd without VCS detection", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-git-ws-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-git-base-" });
      const gitDir = path.join(workspaceRoot, ".git");
      const gitAlias = path.join(workspaceRoot, "git-alias");
      yield* fs.makeDirectory(gitDir, { recursive: true });
      yield* fs.symlink(gitDir, gitAlias);
      const detectCalls: Array<{ readonly cwd: string }> = [];

      for (const badCwd of [gitDir, gitAlias]) {
        const error = yield* Effect.gen(function* () {
          const review = yield* ReviewService.ReviewService;
          return yield* review.getDiffPreview({ cwd: badCwd }).pipe(Effect.flip);
        }).pipe(Effect.provide(makeLayer({ workspaceRoot, baseDir, detectCalls })));
        assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
      }
      assert.deepStrictEqual(detectCalls, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
