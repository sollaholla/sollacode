import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { assert, it } from "@effect/vitest";

import { CheckpointRef, GitCommandError } from "@t3tools/contracts";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { withHardenedGitEnv } from "./gitEnv.ts";
import * as VcsDriver from "./VcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";
import { runVcsDriverContractSuite } from "./testing/VcsDriverContractHarness.ts";

const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-git-vcs-contract-",
});
const GitContractLayer = Layer.mergeAll(GitVcsDriver.vcsLayer, GitVcsDriver.layer).pipe(
  Layer.provide(ServerConfigLayer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(NodeServices.layer),
);

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    yield* driver.execute({
      operation: "GitVcsDriver.contract.git",
      cwd,
      args,
      timeoutMs: 10_000,
    });
  });

type GitContractError = GitCommandError | PlatformError.PlatformError;

runVcsDriverContractSuite<GitVcsDriver.GitVcsDriver, GitContractError>({
  name: "Git",
  kind: "git",
  layer: GitContractLayer,
  fixture: {
    createRepo: (cwd) =>
      Effect.gen(function* () {
        yield* runGit(cwd, ["init"]);
        yield* runGit(cwd, ["config", "user.email", "test@test.com"]);
        yield* runGit(cwd, ["config", "user.name", "Test"]);
      }),
    writeFile: (cwd, relativePath, contents) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const absolutePath = path.join(cwd, relativePath);
        yield* fileSystem.makeDirectory(path.dirname(absolutePath), { recursive: true });
        yield* fileSystem.writeFileString(absolutePath, contents);
      }),
    trackFile: (cwd, relativePath) => runGit(cwd, ["add", relativePath]),
    commit: (cwd, message) => runGit(cwd, ["commit", "-m", message]),
    ignorePath: (cwd, pattern) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), `${pattern}\n`);
      }),
  },
});

it.effect("GitVcsDriver forwards execute env to the VCS process", () => {
  let observedEnv: NodeJS.ProcessEnv | undefined;
  let observedAppendTruncationMarker: boolean | undefined;

  return Effect.gen(function* () {
    const driver = yield* GitVcsDriver.makeVcsDriverShape();

    yield* driver.execute({
      operation: "GitVcsDriver.test.env",
      cwd: "/repo",
      args: ["status"],
      env: {
        GIT_INDEX_FILE: "/tmp/t3-index",
      },
      appendTruncationMarker: true,
    });

    assert.deepStrictEqual(observedEnv, {
      GIT_INDEX_FILE: "/tmp/t3-index",
    });
    assert.strictEqual(observedAppendTruncationMarker, true);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(VcsProcess.VcsProcess)({
          run: (input) =>
            Effect.sync(() => {
              observedEnv = input.env;
              observedAppendTruncationMarker = input.appendTruncationMarker;
              return {
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              };
            }),
        }),
      ),
    ),
  );
});

it("names the owner and the command that allows a refused folder", () => {
  const stderr = [
    "fatal: detected dubious ownership in repository at 'C:/Users/me/acme'",
    "'C:/Users/me/acme' is owned by:",
    "\tBUILTIN/Administrators (S-1-5-32-544)",
    "but the current user is:",
    "\tSTUDIO/me (S-1-5-21-1-2-3-1001)",
    "To add an exception for this directory, call:",
    "",
    "\tgit config --global --add safe.directory C:/Users/me/acme",
  ].join("\n");
  assert.strictEqual(
    GitVcsDriver.gitOwnershipRefusal(stderr, "C:\\Users\\me\\acme"),
    "Git won't use this folder because it is owned by BUILTIN\\Administrators, not the account Solla Code runs as. To allow it, run: git config --global --add safe.directory C:/Users/me/acme",
  );
});

it("leaves a folder that simply is not a repository alone", () => {
  assert.isNull(
    GitVcsDriver.gitOwnershipRefusal(
      "fatal: not a git repository (or any of the parent directories): .git",
      "/tmp/x",
    ),
  );
});

const makeRecordingSpawner = (spawnedArgs: Array<ReadonlyArray<string>>) =>
  ChildProcessSpawner.make((command) => {
    if (ChildProcess.isStandardCommand(command)) {
      spawnedArgs.push(command.args);
    }
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });

it.effect("rejects option-injection refs before spawning git", () => {
  const spawnedArgs: Array<ReadonlyArray<string>> = [];

  return Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;

    const previewErr = yield* driver
      .getReviewDiffPreview({ cwd: "/repo", baseRef: "--output=/tmp/injected" })
      .pipe(Effect.flip);
    assert.strictEqual(previewErr._tag, "GitCommandError");

    const rangeErr = yield* driver
      .readRangeContext("/repo", "--output=/tmp/injected")
      .pipe(Effect.flip);
    assert.strictEqual(rangeErr._tag, "GitCommandError");

    const switchErr = yield* driver
      .switchRef({ cwd: "/repo", refName: "--force" })
      .pipe(Effect.flip);
    assert.strictEqual(switchErr._tag, "GitCommandError");

    const createRefErr = yield* driver
      .createRef({ cwd: "/repo", refName: "--unset-upstream" })
      .pipe(Effect.flip);
    assert.strictEqual(createRefErr._tag, "GitCommandError");

    const worktreeOptionErr = yield* driver
      .createWorktree({ cwd: "/repo", refName: "main", newRefName: "--force", path: null })
      .pipe(Effect.flip);
    assert.strictEqual(worktreeOptionErr._tag, "GitCommandError");

    const worktreeTraversalErr = yield* driver
      .createWorktree({ cwd: "/repo", refName: "main", newRefName: "..\\escape", path: null })
      .pipe(Effect.flip);
    assert.strictEqual(worktreeTraversalErr._tag, "GitCommandError");

    const remoteUrlOptionErr = yield* driver
      .ensureRemote({
        cwd: "/repo",
        preferredName: "origin",
        url: "--upload-pack=sh -c evil",
      })
      .pipe(Effect.flip);
    assert.strictEqual(remoteUrlOptionErr._tag, "GitCommandError");

    const configKeyOptionErr = yield* driver.readConfigValue("/repo", "--list").pipe(Effect.flip);
    assert.strictEqual(configKeyOptionErr._tag, "GitCommandError");

    const mutatingOrQueryCalls = spawnedArgs.filter(
      (args) => args[0] !== "rev-parse" && args[0] !== "symbolic-ref",
    );
    assert.deepStrictEqual(mutatingOrQueryCalls, []);
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provide(ServerConfigLayer),
        Layer.provide(
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, makeRecordingSpawner(spawnedArgs)),
        ),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );
});

it.effect("passes end-of-options '--' before paths in worktree remove", () => {
  const spawnedArgs: Array<ReadonlyArray<string>> = [];

  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const repoCwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-remove-wt-" });
    const driver = yield* GitVcsDriver.GitVcsDriver;
    yield* driver.removeWorktree({ cwd: repoCwd, path: "-leading-dash-worktree", force: true });
    assert.deepStrictEqual(spawnedArgs[0], [
      "worktree",
      "remove",
      "--force",
      "--",
      "-leading-dash-worktree",
    ]);
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provide(ServerConfigLayer),
        Layer.provide(
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, makeRecordingSpawner(spawnedArgs)),
        ),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );
});

it.effect("hardens git env and prevents captureCheckpoint from leaking server env vars", () => {
  const capturedInputs: Array<VcsProcess.VcsProcessInput> = [];
  const prevSecret = process.env.T3CODE_TEST_SECRET_TOKEN;
  process.env.T3CODE_TEST_SECRET_TOKEN = "should-not-leak";

  const mockVcsProcess = Layer.succeed(VcsProcess.VcsProcess, {
    run: (input) =>
      Effect.sync(() => {
        capturedInputs.push(input);
        const gitSubcommand = input.args[2];
        const stdout =
          gitSubcommand === "rev-parse"
            ? input.args.includes("--git-common-dir")
              ? "/tmp/fake-git-common"
              : "1111111111111111111111111111111111111111\n"
            : gitSubcommand === "write-tree" || gitSubcommand === "commit-tree"
              ? "2222222222222222222222222222222222222222\n"
              : "";
        return {
          exitCode: ChildProcessSpawner.ExitCode(0),
          stdout,
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      }),
  });

  return Effect.gen(function* () {
    const vcsDriver = yield* VcsDriver.VcsDriver;
    assert.isDefined(vcsDriver.checkpoints);
    yield* vcsDriver.checkpoints!.captureCheckpoint({
      cwd: "/repo",
      checkpointRef: CheckpointRef.make("refs/t3/checkpoints/test-1"),
    });

    const commitCalls = capturedInputs.filter((call) => call.env !== undefined);
    assert.isAbove(commitCalls.length, 0);
    for (const call of commitCalls) {
      assert.strictEqual(call.env?.T3CODE_TEST_SECRET_TOKEN, undefined);
      assert.strictEqual(call.env?.GIT_AUTHOR_NAME, "Solla Code");
    }

    const hardened = withHardenedGitEnv({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b" });
    assert.strictEqual(hardened.GIT_OPTIONAL_LOCKS, "0");
    assert.strictEqual(hardened.GIT_CONFIG_COUNT, "3");
    assert.strictEqual(hardened.GIT_CONFIG_KEY_1, "core.fsmonitor");
    assert.strictEqual(hardened.GIT_CONFIG_VALUE_1, "false");
    assert.strictEqual(hardened.GIT_CONFIG_KEY_2, "protocol.ext.allow");
    assert.strictEqual(hardened.GIT_CONFIG_VALUE_2, "never");
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        if (prevSecret === undefined) {
          delete process.env.T3CODE_TEST_SECRET_TOKEN;
        } else {
          process.env.T3CODE_TEST_SECRET_TOKEN = prevSecret;
        }
      }),
    ),
    Effect.provide(
      GitVcsDriver.vcsLayer.pipe(
        Layer.provide(mockVcsProcess),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );
});

it.effect(
  "deleteCheckpointRefsByPrefix lists matching refs and deletes them via update-ref --stdin",
  () => {
    const capturedInputs: Array<VcsProcess.VcsProcessInput> = [];
    const mockVcsProcess = Layer.succeed(VcsProcess.VcsProcess, {
      run: (input) =>
        Effect.sync(() => {
          capturedInputs.push(input);
          const stdout = input.args.includes("for-each-ref")
            ? "refs/t3/checkpoints/dGhyZWFkLTE/turn/0\nrefs/t3/checkpoints/dGhyZWFkLTE/turn/1\n"
            : "";
          return {
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdout,
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        }),
    });

    return Effect.gen(function* () {
      const vcsDriver = yield* VcsDriver.VcsDriver;
      yield* vcsDriver.checkpoints!.deleteCheckpointRefsByPrefix!({
        cwd: "/repo",
        refPrefix: "refs/t3/checkpoints/dGhyZWFkLTE/",
      });

      const listCall = capturedInputs.find((call) => call.args.includes("for-each-ref"));
      const deleteCall = capturedInputs.find((call) => call.args.includes("update-ref"));
      assert.isDefined(listCall);
      assert.isDefined(deleteCall);
      assert.strictEqual(
        deleteCall?.stdin,
        "delete refs/t3/checkpoints/dGhyZWFkLTE/turn/0\ndelete refs/t3/checkpoints/dGhyZWFkLTE/turn/1\n",
      );
    }).pipe(
      Effect.provide(
        GitVcsDriver.vcsLayer.pipe(
          Layer.provide(mockVcsProcess),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );
  },
);
