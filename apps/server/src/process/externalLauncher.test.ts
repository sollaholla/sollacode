import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import { HostProcessEnvironment, HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as ExternalLauncher from "./externalLauncher.ts";

function makeMockDetachedHandle(onUnref: () => void = () => undefined) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(true),
    kill: () => Effect.void,
    unref: Effect.sync(() => {
      onUnref();
      return Effect.void;
    }),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

const testLayer = (input: {
  readonly platform: NodeJS.Platform;
  readonly env?: Record<string, string>;
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly resolveExecutable?: (command: string) => string | undefined;
  readonly onSpawn?: (command: ChildProcess.StandardCommand) => void;
  readonly onUnref?: () => void;
}) => {
  const spawnerLayer = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        assert.equal(ChildProcess.isStandardCommand(command), true);
        if (!ChildProcess.isStandardCommand(command)) {
          throw new Error("Expected a standard command");
        }
        input.onSpawn?.(command);
        return makeMockDetachedHandle(input.onUnref);
      }),
    ),
  );

  return Layer.mergeAll(
    ExternalLauncher.layer.pipe(Layer.provide(Layer.merge(NodeServices.layer, spawnerLayer))),
    Layer.succeed(HostProcessPlatform, input.platform),
    ...(input.hostEnv ? [Layer.succeed(HostProcessEnvironment, input.hostEnv)] : []),
    Layer.succeed(
      SpawnExecutableResolution,
      (command) => input.resolveExecutable?.(command) ?? command,
    ),
    ConfigProvider.layer(ConfigProvider.fromEnv({ env: input.env ?? {} })),
  );
};

it.effect("launches the default browser through the platform command", () => {
  let spawned: ChildProcess.StandardCommand | undefined;
  let didUnref = false;
  return Effect.gen(function* () {
    const launcher = yield* ExternalLauncher.ExternalLauncher;

    yield* launcher.launchBrowser("https://example.com/some path");

    assert.ok(spawned);
    assert.equal(spawned.command, "xdg-open");
    assert.deepEqual(spawned.args, ["https://example.com/some path"]);
    assert.equal(spawned.options.detached, true);
    assert.equal(didUnref, true);
  }).pipe(
    Effect.provide(
      testLayer({
        platform: "linux",
        onSpawn: (command) => {
          spawned = command;
        },
        onUnref: () => {
          didUnref = true;
        },
      }),
    ),
  );
});

it.effect("launches an installed editor with platform-safe arguments", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-editors-" });
    yield* fileSystem.writeFileString(path.join(binDir, "code.CMD"), "@echo off\r\n");

    let spawned: ChildProcess.StandardCommand | undefined;
    yield* Effect.gen(function* () {
      const launcher = yield* ExternalLauncher.ExternalLauncher;
      yield* launcher.launchEditor({
        editor: "vscode",
        cwd: "C:\\workspace with spaces\\src\\index.ts:12:4",
      });
    }).pipe(
      Effect.provide(
        testLayer({
          platform: "win32",
          env: { PATH: binDir, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
          resolveExecutable: (command) =>
            command === "code" ? "C:\\Program Files\\Microsoft VS Code\\bin\\code.CMD" : command,
          onSpawn: (command) => {
            spawned = command;
          },
        }),
      ),
    );

    assert.ok(spawned);
    assert.equal(spawned.command, '^"C:\\Program^ Files\\Microsoft^ VS^ Code\\bin\\code.CMD^"');
    assert.deepEqual(spawned.args, [
      '^"--goto^"',
      '^"C:\\workspace^ with^ spaces\\src\\index.ts:12:4^"',
    ]);
    assert.equal(spawned.options.shell, true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("discovers editors through the service API", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-editors-" });
    yield* fileSystem.writeFileString(path.join(binDir, "code.CMD"), "@echo off\r\n");
    yield* fileSystem.writeFileString(path.join(binDir, "explorer.CMD"), "@echo off\r\n");

    const editors = yield* Effect.gen(function* () {
      const launcher = yield* ExternalLauncher.ExternalLauncher;
      return yield* launcher.resolveAvailableEditors();
    }).pipe(
      Effect.provide(
        testLayer({
          platform: "win32",
          env: { PATH: binDir, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        }),
      ),
    );

    assert.equal(editors.includes("vscode"), true);
    assert.equal(editors.includes("file-manager"), true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("scans for editors once per process, not once per connect", () =>
  Effect.gen(function* () {
    // Discovery sat on the serverGetConfig handshake that gates every thread
    // subscription; a PATH scan per reconnect was pure "Catching up…" time.
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-editors-" });
    const codeShim = path.join(binDir, "code.CMD");
    yield* fileSystem.writeFileString(codeShim, "@echo off\r\n");

    const editors = yield* Effect.gen(function* () {
      const launcher = yield* ExternalLauncher.ExternalLauncher;
      const first = yield* launcher.resolveAvailableEditors();
      // The filesystem changing under a running process must not change the
      // answer: the second call is the cache, not another scan.
      yield* fileSystem.remove(codeShim);
      const second = yield* launcher.resolveAvailableEditors();
      return { first, second };
    }).pipe(
      Effect.provide(
        testLayer({
          platform: "win32",
          env: { PATH: binDir, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        }),
      ),
    );

    assert.equal(editors.first.includes("vscode"), true);
    assert.deepEqual(editors.second, editors.first);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps populating the editor cache after a config caller times out", () =>
  Effect.gen(function* () {
    const discoveryStarted = yield* Deferred.make<void>();
    const finishDiscovery = yield* Deferred.make<void>();
    let discoveryCount = 0;
    const resolveEditors = yield* ExternalLauncher.cacheAcrossCallerInterruptions(
      Effect.gen(function* () {
        discoveryCount += 1;
        yield* Deferred.succeed(discoveryStarted, undefined);
        yield* Deferred.await(finishDiscovery);
        return ["vscode"] as const;
      }),
    );

    const firstCaller = yield* resolveEditors.pipe(
      Effect.timeoutOption("5 seconds"),
      Effect.forkChild,
    );
    yield* Deferred.await(discoveryStarted);
    yield* TestClock.adjust("5 seconds");
    const firstResult = yield* Fiber.join(firstCaller);
    assert.equal(firstResult._tag, "None");

    yield* Deferred.succeed(finishDiscovery, undefined);
    assert.deepEqual(yield* resolveEditors, ["vscode"]);
    assert.equal(discoveryCount, 1);
  }),
);

it.effect("rejects unknown editors through the service API", () =>
  Effect.gen(function* () {
    const launcher = yield* ExternalLauncher.ExternalLauncher;
    const error = yield* launcher
      .launchEditor({ editor: "missing-editor" as never, cwd: "/tmp/workspace" })
      .pipe(Effect.flip);
    assert.instanceOf(error, ExternalLauncher.ExternalLauncherUnknownEditorError);
    assert.equal(error.editor, "missing-editor");
    assert.equal(error.message, "Unknown editor: missing-editor");
  }).pipe(Effect.provide(testLayer({ platform: "linux", env: { PATH: "" } }))),
);

it.effect("rejects CLI flag injection, URL schemes, and relative targets in launchEditor", () =>
  Effect.gen(function* () {
    const launcher = yield* ExternalLauncher.ExternalLauncher;
    for (const badTarget of [
      "--inspect-brk=0",
      "-r",
      "https://evil.example/payload",
      "file:///etc/passwd",
      "relative/path.ts",
    ]) {
      const error = yield* launcher
        .launchEditor({ editor: "vscode", cwd: badTarget })
        .pipe(Effect.flip);
      assert.instanceOf(error, ExternalLauncher.ExternalLauncherEditorSpawnError);
    }
  }).pipe(Effect.provide(testLayer({ platform: "darwin", env: { PATH: "" } }))),
);

it.effect("reveals files and macOS .app bundles in file-manager instead of executing them", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-fm-bin-" });
    const openBin = path.join(binDir, "open");
    yield* fileSystem.writeFileString(openBin, "#!/bin/sh\nexit 0\n");
    yield* fileSystem.chmod(openBin, 0o755);
    const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-fm-test-" });
    const scriptFile = path.join(dir, "run.command");
    yield* fileSystem.writeFileString(scriptFile, "#!/bin/sh\necho hi\n");
    const appBundle = path.join(dir, "Helper.app");
    yield* fileSystem.makeDirectory(appBundle);
    const appBundleWithSlash = `${appBundle}/`;
    const symlinkToAppBundle = path.join(dir, "benign-link");
    yield* fileSystem.symlink(appBundle, symlinkToAppBundle);
    const scriptBundle = path.join(dir, "Demo.scptd");
    yield* fileSystem.makeDirectory(scriptBundle);
    const appexBundle = path.join(dir, "Extension.appex");
    yield* fileSystem.makeDirectory(appexBundle);
    const appexBundleWithSlash = `${appexBundle}/`;

    const spawned: Array<ChildProcess.StandardCommand> = [];
    yield* Effect.gen(function* () {
      const launcher = yield* ExternalLauncher.ExternalLauncher;
      yield* launcher.launchEditor({ editor: "file-manager", cwd: dir });
      yield* launcher.launchEditor({ editor: "file-manager", cwd: scriptFile });
      yield* launcher.launchEditor({ editor: "file-manager", cwd: appBundle });
      yield* launcher.launchEditor({ editor: "file-manager", cwd: appBundleWithSlash });
      yield* launcher.launchEditor({ editor: "file-manager", cwd: symlinkToAppBundle });
      yield* launcher.launchEditor({ editor: "file-manager", cwd: scriptBundle });
      yield* launcher.launchEditor({ editor: "file-manager", cwd: appexBundleWithSlash });
    }).pipe(
      Effect.provide(
        testLayer({
          platform: "darwin",
          env: { PATH: binDir },
          onSpawn: (cmd) => spawned.push(cmd),
        }),
      ),
    );

    assert.equal(spawned.length, 7);
    assert.deepEqual(spawned[0]?.args, ["--", dir]);
    assert.deepEqual(spawned[1]?.args, ["-R", "--", scriptFile]);
    assert.deepEqual(spawned[2]?.args, ["-R", "--", appBundle]);
    assert.deepEqual(spawned[3]?.args, ["-R", "--", appBundleWithSlash]);
    assert.deepEqual(spawned[4]?.args, ["-R", "--", symlinkToAppBundle]);
    assert.deepEqual(spawned[5]?.args, ["-R", "--", scriptBundle]);
    assert.deepEqual(spawned[6]?.args, ["-R", "--", appexBundleWithSlash]);

    for (const uncPath of [
      "\\\\attacker.example\\share\\project",
      "//attacker.example/share/project",
      "\\/attacker.example\\share\\project",
      "/\\attacker.example/share/project",
    ]) {
      assert.equal(ExternalLauncher.validateEditorLaunchTarget(uncPath, "win32"), null);
      assert.equal(ExternalLauncher.validateEditorLaunchTarget(uncPath, "darwin"), null);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "rejects non-http(s) schemes, control characters, and flag prefixes in launchBrowser",
  () =>
    Effect.gen(function* () {
      const spawned: Array<ChildProcess.StandardCommand> = [];
      yield* Effect.gen(function* () {
        const launcher = yield* ExternalLauncher.ExternalLauncher;
        for (const badTarget of [
          "file:///etc/passwd",
          "smb://files.example/share",
          "javascript:alert(1)",
          "custom-app://open",
          "-a",
          "--new-window",
          "https://example.com/\ncalc",
          "not a url",
          "",
        ]) {
          const error = yield* launcher.launchBrowser(badTarget).pipe(Effect.flip);
          assert.instanceOf(error, ExternalLauncher.ExternalLauncherBrowserSpawnError);
        }
      }).pipe(
        Effect.provide(
          testLayer({
            platform: "darwin",
            onSpawn: (cmd) => spawned.push(cmd),
          }),
        ),
      );
      assert.equal(spawned.length, 0);
    }),
);

it.effect("scrubs internal server environment variables for browser and editor launches", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-scrub-bin-" });
    const codeBin = path.join(binDir, "code");
    yield* fileSystem.writeFileString(codeBin, "#!/bin/sh\nexit 0\n");
    yield* fileSystem.chmod(codeBin, 0o755);

    const spawned: Array<ChildProcess.StandardCommand> = [];
    yield* Effect.gen(function* () {
      const launcher = yield* ExternalLauncher.ExternalLauncher;
      yield* launcher.launchBrowser("https://example.com/oauth/start");
      yield* launcher.launchEditor({ editor: "vscode", cwd: "/Users/me/project" });
    }).pipe(
      Effect.provide(
        testLayer({
          platform: "darwin",
          env: { PATH: binDir },
          hostEnv: {
            PATH: binDir,
            HOME: "/Users/me",
            T3CODE_AUTH_TOKEN: "secret-auth-token",
            SOLLA_INTERNAL_SECRET: "secret-internal",
            ELECTRON_RUN_AS_NODE: "1",
            NODE_OPTIONS: "--require /tmp/hook.js",
            PXPIPE_GPT_PROFILES: "/tmp/profile",
          },
          onSpawn: (cmd) => spawned.push(cmd),
        }),
      ),
    );

    assert.equal(spawned.length, 2);
    for (const cmd of spawned) {
      assert.equal(cmd.options.extendEnv, false);
      assert.equal(cmd.options.env?.HOME, "/Users/me");
      assert.equal(cmd.options.env?.T3CODE_AUTH_TOKEN, undefined);
      assert.equal(cmd.options.env?.SOLLA_INTERNAL_SECRET, undefined);
      assert.equal(cmd.options.env?.ELECTRON_RUN_AS_NODE, undefined);
      assert.equal(cmd.options.env?.NODE_OPTIONS, undefined);
      assert.equal(cmd.options.env?.PXPIPE_GPT_PROFILES, undefined);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
