// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import { SshPasswordPrompt } from "./auth.ts";
import { remoteStateKey } from "./command.ts";
import { SshCommandError } from "./errors.ts";
import {
  buildRemoteLaunchScript,
  buildRemotePairingScript,
  buildRemoteStopScript,
  buildRemoteT3RunnerScript,
  describeReadinessCause,
  issueRemotePairingToken,
  launchOrReuseRemoteServer,
  REMOTE_PICK_PORT_SCRIPT,
  SshEnvironmentManager,
  waitForHttpReady,
} from "./tunnel.ts";

const TEST_NODE_ENGINE_RANGE = "^22.16 || ^23.11 || >=24.10";

const makeSuccessfulProcess = (stdout: string) => {
  const stdoutStream = Stream.make(new TextEncoder().encode(stdout));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: stdoutStream,
    stderr: Stream.empty,
    all: stdoutStream,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

const makeDelayedSuccessfulProcess = (stdout: string, delayMs: number) => {
  const process = makeSuccessfulProcess(stdout);
  return {
    ...process,
    exitCode: Effect.sleep(Duration.millis(delayMs)).pipe(
      Effect.as(ChildProcessSpawner.ExitCode(0)),
    ),
  };
};

const makeRunningProcess = (onKill: () => void) => {
  let finish: ((exitCode: ChildProcessSpawner.ExitCode) => void) | null = null;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    exitCode: Effect.callback<ChildProcessSpawner.ExitCode>((resume) => {
      finish = (exitCode) => resume(Effect.succeed(exitCode));
      return Effect.sync(() => {
        finish = null;
      });
    }),
    isRunning: Effect.succeed(true),
    kill: () =>
      Effect.sync(() => {
        onKill();
        finish?.(ChildProcessSpawner.ExitCode(143));
      }),
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

const testHttpClient = HttpClient.make((request) =>
  Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 200 }))),
);

const hangingHttpClient = HttpClient.make(() => Effect.never);

const testNetService = NetService.NetService.of({
  canListenOnHost: () => Effect.succeed(true),
  isPortAvailableOnLoopback: () => Effect.succeed(true),
  reserveLoopbackPort: () => Effect.succeed(41_773),
  findAvailablePort: (preferred) => Effect.succeed(preferred),
});

function commandArgs(command: ChildProcess.Command): ReadonlyArray<string> {
  return command._tag === "StandardCommand" ? command.args : [];
}

describe("ssh tunnel scripts", () => {
  it("builds the remote t3 runner with npx and npm fallbacks", () => {
    const script = buildRemoteT3RunnerScript({ nodeEngineRange: TEST_NODE_ENGINE_RANGE });

    assert.include(script, "T3_NODE_SCRIPT_PATH=''");
    assert.include(script, 'exec t3 "$@"');
    assert.include(script, 'exec "$T3_CLI_PATH" "$@"');
    assert.include(
      script,
      "could not install %s because node/npm/npx are unavailable on PATH. Install Node or configure a supported version manager for non-interactive shells.\\n' 't3@latest' >&2",
    );
    assert.include(script, "require_installed_t3_cli npx --yes --package 't3@latest'");
    assert.include(script, "require_installed_t3_cli npm exec --yes --package 't3@latest'");
    assert.include(script, "npm produced no t3 executable");
    assert.include(script, 'prepend_path_if_dir "$HOME/.local/bin"');
    assert.include(script, `T3_NODE_ENGINE_RANGE='${TEST_NODE_ENGINE_RANGE}'`);
    assert.include(script, "remote_node_satisfies_engine()");
    assert.include(script, "function satisfiesSemverRange");
    assert.include(script, "satisfiesSemverRange(rawVersion, range)");
    assert.include(script, 'prepend_path_if_dir "/home/linuxbrew/.linuxbrew/bin"');
    assert.include(script, 'prepend_path_if_dir "$VOLTA_HOME/bin"');
    assert.include(script, 'prepend_path_if_dir "$HOME/.asdf/shims"');
    assert.include(script, 'prepend_path_if_dir "$HOME/.local/share/mise/shims"');
    assert.include(script, 'eval "$(fnm env --shell bash)"');
    assert.include(script, "fnm use --silent-if-unchanged");
    assert.include(script, "fnm use default");
    assert.include(script, 'prepend_path_if_dir "$HOME/.nodenv/shims"');
    assert.include(script, 'NVM_DIR="$HOME/.nvm"');
    assert.include(script, "nvm use --silent default");
    assert.include(script, 'for T3_NODE_BIN in "$NVM_DIR"/versions/node/*/bin');
    assert.notInclude(script, "ensure $NVM_DIR/nvm.sh is available");
  });

  it("does not hard-code a remote node engine range", () => {
    const script = buildRemoteT3RunnerScript();

    assert.include(script, "T3_NODE_ENGINE_RANGE=''");
    assert.notInclude(script, TEST_NODE_ENGINE_RANGE);
  });

  it("shell-quotes package specs safely across all runner lines without command injection", () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-ssh-quote-"));
    const canaryPath = NodePath.join(tempDir, "t3-owned");
    const adversarialSpec = `t3@nightly; touch ${canaryPath}; $(touch ${canaryPath}); \`touch ${canaryPath}\`; 'quoted'`;
    try {
      const script = buildRemoteT3RunnerScript({
        packageSpec: adversarialSpec,
      });

      const syntaxCheck = NodeChildProcess.spawnSync("/bin/sh", ["-n"], {
        input: script,
        encoding: "utf8",
      });
      assert.equal(
        syntaxCheck.status,
        0,
        `generated runner has syntax error: ${syntaxCheck.stderr}`,
      );

      // Execute the generated runner with an empty PATH and empty HOME so it
      // traverses the final "missing t3 CLI and could not install %s" printf
      // fallback — verifying zero command execution and literal stderr output.
      const runResult = NodeChildProcess.spawnSync("/bin/sh", ["-s"], {
        input: script,
        encoding: "utf8",
        env: {
          HOME: tempDir,
          PATH: "",
        },
      });
      assert.equal(runResult.status, 1);
      assert.isFalse(
        NodeFS.existsSync(canaryPath),
        "adversarial packageSpec must never execute shell commands",
      );
      assert.include(runResult.stderr, adversarialSpec);
    } finally {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("builds the remote t3 runner with a node script override", () => {
    const script = buildRemoteT3RunnerScript({
      nodeScriptPath: "/Users/julius/Development/Work/codething-mvp/apps/server/dist/bin.mjs",
    });

    assert.include(
      script,
      "T3_NODE_SCRIPT_PATH='/Users/julius/Development/Work/codething-mvp/apps/server/dist/bin.mjs'",
    );
    assert.include(script, 'exec node "$T3_NODE_SCRIPT_PATH" "$@"');
  });

  it("uses the remote t3 runner for launch and pairing scripts", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;

    assert.include(
      buildRemoteLaunchScript({ nodeEngineRange: TEST_NODE_ENGINE_RANGE }),
      '[ -n "$REMOTE_PID" ] && [ -n "$REMOTE_PORT" ] && kill -0 "$REMOTE_PID" 2>/dev/null',
    );
    assert.include(buildRemoteLaunchScript(), "RUNNER_CHANGED=1");
    assert.include(buildRemoteLaunchScript(), "ensure_remote_node_path()");
    assert.include(buildRemoteLaunchScript(), "if ! ensure_remote_node_path; then");
    assert.include(
      buildRemoteLaunchScript({ nodeEngineRange: TEST_NODE_ENGINE_RANGE }),
      `T3_NODE_ENGINE_RANGE='${TEST_NODE_ENGINE_RANGE}'`,
    );
    assert.include(
      buildRemoteLaunchScript({ nodeEngineRange: TEST_NODE_ENGINE_RANGE }),
      "does not satisfy required range ",
    );
    assert.include(buildRemoteLaunchScript(), 'kill "$REMOTE_PID" 2>/dev/null || true');
    assert.include(buildRemoteLaunchScript(), "wait_ready");
    assert.include(buildRemoteLaunchScript(), '"$RUNNER_FILE" serve --host 127.0.0.1');
    assert.include(buildRemoteLaunchScript(), '--base-dir "$DEFAULT_SERVER_HOME"');
    assert.notInclude(buildRemoteLaunchScript(), "server-home");
    assert.include(buildRemoteLaunchScript(), "Remote T3 server did not become ready");
    assert.include(buildRemoteLaunchScript(), 'wait_ready "60000"');
    assert.include(buildRemoteLaunchScript(), 'if [ -s "$LOG_FILE" ]; then');
    assert.include(buildRemoteLaunchScript(), "It wrote nothing to %s");
    assert.include(buildRemoteLaunchScript({ packageSpec: "t3@nightly" }), "t3@nightly");
    assert.include(
      buildRemotePairingScript(target),
      '"$RUNNER_FILE" auth pairing create --base-dir "$PAIRING_BASE_DIR" --json',
    );
    assert.include(buildRemotePairingScript(target), 'PAIRING_BASE_DIR="$DEFAULT_SERVER_HOME"');
    assert.notInclude(buildRemotePairingScript(target), "server-home");
    assert.include(buildRemotePairingScript(target, { packageSpec: "t3@nightly" }), "t3@nightly");
    assert.include(
      buildRemoteStopScript(target),
      'if [ "$REMOTE_MANAGED" != "external" ] && [ -n "$REMOTE_PID" ]',
    );
    assert.include(buildRemoteStopScript(target), 'kill "$REMOTE_PID" 2>/dev/null || true');
    assert.include(buildRemoteStopScript(target), 'rm -f "$PID_FILE" "$PORT_FILE" "$MANAGED_FILE"');
    assert.include(
      buildRemoteLaunchScript(),
      'DEFAULT_RUNTIME_FILE="$DEFAULT_SERVER_HOME/userdata/server-runtime.json"',
    );
    assert.include(buildRemoteLaunchScript(), "resolve_default_runtime_port()");
    assert.include(
      buildRemoteLaunchScript(),
      'DEFAULT_RUNTIME_INFO="$(resolve_default_runtime_port',
    );
    assert.include(
      buildRemoteLaunchScript(),
      "if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port))",
    );
    assert.notInclude(
      buildRemoteLaunchScript(),
      'PID_TO_STOP="${REMOTE_PID:-$DEFAULT_RUNTIME_PID}"',
    );
    assert.include(buildRemoteLaunchScript(), 'REMOTE_PORT="$DEFAULT_REMOTE_PORT"');
    assert.include(buildRemoteLaunchScript(), 'rm -f "$PID_FILE"');
    assert.include(buildRemoteLaunchScript(), "printf 'external\\n' >\"$MANAGED_FILE\"");
    assert.include(buildRemoteLaunchScript(), 'if [ -z "$REMOTE_PORT" ]; then');
    assert.isBelow(
      buildRemoteLaunchScript().indexOf('if [ "$REMOTE_MANAGED" = "managed" ]'),
      buildRemoteLaunchScript().indexOf("printf 'external\\n' >\"$MANAGED_FILE\""),
    );
    assert.isBelow(
      buildRemoteLaunchScript().indexOf('DEFAULT_RUNTIME_INFO="$(resolve_default_runtime_port'),
      buildRemoteLaunchScript().indexOf('elif [ -n "$REMOTE_PID" ]'),
    );
  });

  it.effect("accepts launch JSON after remote shell startup noise", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;
    const spawnedCommands: Array<ReadonlyArray<string>> = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        spawnedCommands.push(commandArgs(command));
        return makeSuccessfulProcess('loaded nvm default\n{"remotePort":3774}\n');
      }),
    );
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const processLayer = Layer.merge(NodeServices.layer, spawnerLayer);

    return Effect.gen(function* () {
      const result = yield* launchOrReuseRemoteServer(target);
      assert.equal(result.remotePort, 3774);
      assert.deepEqual(spawnedCommands[0]?.slice(-5, -1), ["sh", "-l", "-s", "--"]);
    }).pipe(Effect.provide(processLayer));
  });

  it.effect("allows cold remote launches to exceed the default SSH command timeout", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeDelayedSuccessfulProcess('{"remotePort":3774}\n', 75_000)),
    );
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const processLayer = Layer.mergeAll(NodeServices.layer, spawnerLayer, TestClock.layer());

    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(launchOrReuseRemoteServer(target));
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.seconds(75));

      const result = yield* Fiber.join(fiber);
      assert.equal(result.remotePort, 3774);
    }).pipe(Effect.provide(processLayer));
  });

  it("allows the remote port picker to run without a state file path", () => {
    assert.include(REMOTE_PICK_PORT_SCRIPT, 'const filePath = process.argv[2] ?? "";');
  });

  it.effect("bounds each HTTP readiness probe so retries cannot hang on one request", () =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.result(
          waitForHttpReady({
            baseUrl: "http://127.0.0.1:41773/",
            timeoutMs: 1_000,
            intervalMs: 100,
            probeTimeoutMs: 250,
          }),
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.millis(1_000));

      const result = yield* Fiber.join(fiber);

      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.include(result.failure.message, "Timed out waiting 1000ms");
      }
    }).pipe(
      Effect.provide(
        Layer.merge(TestClock.layer(), Layer.succeed(HttpClient.HttpClient, hangingHttpClient)),
      ),
    ),
  );

  it("preserves primitive readiness reason values in diagnostic output", () => {
    assert.deepEqual(
      describeReadinessCause({
        _tag: "HttpClientError",
        message: "Backend readiness probe failed.",
        reason: "authentication failed",
        cause: "upstream closed",
      }),
      {
        _tag: "HttpClientError",
        message: "Backend readiness probe failed.",
        reason: "authentication failed",
        cause: "upstream closed",
      },
    );
  });

  it.effect("accepts pretty-printed pairing JSON from the remote CLI", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        makeSuccessfulProcess(`{
  "id": "88941235-6ed5-4184-a2ff-5339e2075958",
  "credential": "LCL4R2TPHDKQ",
  "scopes": ["orchestration:read"],
  "expiresAt": "2026-04-29T01:01:20.994Z"
}

`),
      ),
    );
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const processLayer = Layer.merge(NodeServices.layer, spawnerLayer);
    return Effect.gen(function* () {
      const result = yield* issueRemotePairingToken(target);
      assert.equal(result.credential, "LCL4R2TPHDKQ");
    }).pipe(Effect.provide(processLayer));
  });

  it.effect("accepts pretty-printed pairing JSON after remote shell startup noise", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        makeSuccessfulProcess(`loaded nvm default
{
  "id": "88941235-6ed5-4184-a2ff-5339e2075958",
  "credential": "LCL4R2TPHDKQ",
  "scopes": ["orchestration:read"],
  "expiresAt": "2026-04-29T01:01:20.994Z"
}

`),
      ),
    );
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const processLayer = Layer.merge(NodeServices.layer, spawnerLayer);
    return Effect.gen(function* () {
      const result = yield* issueRemotePairingToken(target);
      assert.equal(result.credential, "LCL4R2TPHDKQ");
    }).pipe(Effect.provide(processLayer));
  });

  it.effect("rejects out-of-range remote ports returned by SSH launch", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "acme",
      port: 2222,
    } as const;
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeSuccessfulProcess('{"remotePort":70000}\n')),
    );
    const processLayer = Layer.merge(
      NodeServices.layer,
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    return Effect.gen(function* () {
      const outcome = yield* Effect.result(launchOrReuseRemoteServer(target));
      assert.isTrue(Result.isFailure(outcome));
      if (Result.isFailure(outcome)) {
        assert.include(outcome.failure.message, "invalid remote port");
      }
    }).pipe(Effect.provide(processLayer));
  });

  it.effect("redacts raw stdout in SshPairingError when pairing output is malformed", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "acme",
      port: 2222,
    } as const;
    const leakedToken = "SECRET_PAIR_TOKEN_999";
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeSuccessfulProcess(`not valid json {"credential":"${leakedToken}"`)),
    );
    const processLayer = Layer.merge(
      NodeServices.layer,
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    return Effect.gen(function* () {
      const outcome = yield* Effect.result(issueRemotePairingToken(target));
      assert.isTrue(Result.isFailure(outcome));
      if (Result.isFailure(outcome)) {
        assert.equal(outcome.failure._tag, "SshPairingError");
        if (outcome.failure._tag === "SshPairingError") {
          assert.equal(outcome.failure.stdout, "");
          assert.notInclude(outcome.failure.stdout, leakedToken);
        }
      }
    }).pipe(Effect.provide(processLayer));
  });

  it("hardens remote launch and pairing scripts with umask 077, mode 700, and atomic runner writes", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "acme",
      port: 2222,
    } as const;
    const launchScript = buildRemoteLaunchScript();
    const pairingScript = buildRemotePairingScript(target);

    assert.include(launchScript, "umask 077");
    assert.include(launchScript, 'chmod 700 "$STATE_DIR"');
    assert.include(pairingScript, "umask 077");
    assert.include(pairingScript, 'chmod 700 "$STATE_DIR"');
    assert.include(pairingScript, 'RUNNER_NEXT="$STATE_DIR/run-t3.next.$$"');
    assert.include(pairingScript, 'mv "$RUNNER_NEXT" "$RUNNER_FILE"');
  });

  it.effect.each(["successful stop", "failed stop"] as const)(
    "closes the tunnel scope and starts fresh after a %s",
    (mode) => {
      const spawnedCommands: Array<ReadonlyArray<string>> = [];
      let tunnelKillCount = 0;
      let stopCommandCount = 0;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          const args = commandArgs(command);
          spawnedCommands.push(args);
          if (args.includes("-N")) {
            return makeRunningProcess(() => {
              tunnelKillCount += 1;
            });
          }
          const shIndex = args.indexOf("sh");
          if (shIndex !== -1 && args.slice(shIndex + 1).includes("--")) {
            return makeSuccessfulProcess('{"remotePort":3773}\n');
          }
          if (args.includes("sh")) {
            stopCommandCount += 1;
            if (mode === "failed stop" && stopCommandCount === 1) {
              return {
                ...makeSuccessfulProcess(""),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
                stderr: Stream.make(
                  new TextEncoder().encode("Remote T3 server did not stop within 2 seconds.\n"),
                ),
              };
            }
            return makeSuccessfulProcess('{"stopped":true}\n');
          }
          return makeSuccessfulProcess("\n");
        }),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, testHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshPasswordPrompt.disabledLayer,
        SshEnvironmentManager.layer(),
      );
      const target = {
        alias: "devbox",
        hostname: "devbox.example.com",
        username: "julius",
        port: 2222,
      } as const;

      return Effect.gen(function* () {
        const manager = yield* SshEnvironmentManager;

        const first = yield* manager.ensureEnvironment(target);
        assert.equal(first.httpBaseUrl, "http://127.0.0.1:41773/");
        const firstTunnelArgs = spawnedCommands.find((args) => args.includes("-N"));
        assert.isDefined(firstTunnelArgs);
        assert.include(firstTunnelArgs, "ControlMaster=no");
        assert.include(firstTunnelArgs, "ControlPath=none");
        assert.include(firstTunnelArgs, "ControlPersist=no");
        const tunnelHostIdx = firstTunnelArgs.indexOf("julius@devbox");
        assert.isAbove(tunnelHostIdx, 0);
        assert.equal(firstTunnelArgs[tunnelHostIdx - 1], "--");

        const disconnected = yield* Effect.result(manager.disconnectEnvironment(target));
        if (mode === "failed stop") {
          assert.isTrue(Result.isFailure(disconnected));
          if (Result.isFailure(disconnected)) {
            assert.instanceOf(disconnected.failure, SshCommandError);
            assert.equal(
              disconnected.failure.message,
              "Remote T3 server did not stop within 2 seconds.",
            );
          }
        } else {
          assert.isTrue(Result.isSuccess(disconnected));
        }
        assert.equal(tunnelKillCount, 1);
        assert.equal(stopCommandCount, 1);

        if (mode === "failed stop") {
          yield* manager.disconnectEnvironment(target);
          assert.equal(tunnelKillCount, 1);
          assert.equal(stopCommandCount, 2);
        }

        yield* manager.ensureEnvironment(target);

        assert.equal(spawnedCommands.filter((args) => args.includes("-N")).length, 2);
        assert.equal(tunnelKillCount, 1);
      }).pipe(
        Effect.provide(layer),
        Effect.scoped,
        Effect.andThen(
          Effect.sync(() => {
            assert.equal(tunnelKillCount, 2);
            assert.equal(stopCommandCount, mode === "failed stop" ? 3 : 2);
          }),
        ),
      );
    },
  );

  it.effect.each(["local tunnel", "remote server"] as const)(
    "waits for %s shutdown before reconnecting the same target",
    (stalledStep) =>
      Effect.gen(function* () {
        const shutdownStarted = yield* Deferred.make<void>();
        const finishShutdown = yield* Deferred.make<void>();
        const reconnectsStarted = yield* Deferred.make<void>();
        const pauseShutdown = Deferred.succeed(shutdownStarted, undefined).pipe(
          Effect.andThen(Deferred.await(finishShutdown)),
        );
        let resolutions = 0;
        let launches = 0;
        let tunnels = 0;
        let stops = 0;
        let remoteRunning = false;
        const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const args = commandArgs(command);
            const isTarget = args.includes(target.alias);
            if (args.includes("-G")) {
              if (isTarget && ++resolutions === 4) {
                yield* Deferred.succeed(reconnectsStarted, undefined);
              }
              return makeSuccessfulProcess("");
            }
            if (args.includes("-N")) {
              const tunnel = makeRunningProcess(() => undefined);
              if (isTarget && ++tunnels === 1 && stalledStep === "local tunnel") {
                return {
                  ...tunnel,
                  kill: (options?: ChildProcess.KillOptions) =>
                    pauseShutdown.pipe(Effect.andThen(tunnel.kill(options))),
                };
              }
              return tunnel;
            }
            const shIndex = args.indexOf("sh");
            if (shIndex !== -1 && args.slice(shIndex + 1).includes("--")) {
              if (isTarget) {
                launches += 1;
                remoteRunning = true;
              }
              return makeSuccessfulProcess('{"remotePort":3773}\n');
            }
            const stop = makeSuccessfulProcess('{"stopped":true}\n');
            if (!isTarget) return stop;
            const pause = ++stops === 1 && stalledStep === "remote server";
            return {
              ...stop,
              exitCode: (pause ? pauseShutdown : Effect.void).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    remoteRunning = false;
                    return ChildProcessSpawner.ExitCode(0);
                  }),
                ),
              ),
            };
          }),
        );
        const layer = Layer.mergeAll(
          NodeServices.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Layer.succeed(HttpClient.HttpClient, testHttpClient),
          Layer.succeed(NetService.NetService, testNetService),
          SshPasswordPrompt.disabledLayer,
          SshEnvironmentManager.layer(),
        );
        yield* Effect.gen(function* () {
          const manager = yield* SshEnvironmentManager;
          yield* manager.ensureEnvironment(target);
          const disconnect = yield* Effect.forkChild(manager.disconnectEnvironment(target));
          yield* Deferred.await(shutdownStarted);
          const firstReconnect = yield* Effect.forkChild(manager.ensureEnvironment(target));
          const secondReconnect = yield* Effect.forkChild(manager.ensureEnvironment(target));
          yield* Deferred.await(reconnectsStarted);

          yield* manager.ensureEnvironment({
            alias: "other",
            hostname: "other",
            username: null,
            port: null,
          });
          yield* TestClock.adjust(Duration.zero);
          const launchesBeforeShutdown = launches;
          yield* Deferred.succeed(finishShutdown, undefined);
          yield* Fiber.join(disconnect);
          const first = yield* Fiber.join(firstReconnect);
          const second = yield* Fiber.join(secondReconnect);

          assert.equal(launchesBeforeShutdown, 1);
          assert.equal(launches, 2);
          assert.equal(tunnels, 2);
          assert.isTrue(remoteRunning);
          assert.equal(first.httpBaseUrl, second.httpBaseUrl);
        }).pipe(
          Effect.ensuring(Deferred.succeed(finishShutdown, undefined)),
          Effect.provide(layer),
          Effect.scoped,
        );
      }),
  );

  describe("remote launch script reconnect behavior", () => {
    const startReadyHttpChild = (): Promise<{
      readonly child: NodeChildProcess.ChildProcess;
      readonly pid: number;
      readonly port: number;
    }> =>
      new Promise((resolve, reject) => {
        const script = [
          'const http = require("node:http");',
          'const srv = http.createServer((_req, res) => { res.statusCode = 200; res.end("ok"); });',
          'srv.listen(0, "127.0.0.1", () => {',
          '  process.stdout.write(String(srv.address().port) + "\\n");',
          "});",
        ].join("\n");
        const child = NodeChildProcess.spawn(process.execPath, ["-e", script], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let output = "";
        child.once("error", reject);
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          output += chunk;
          const newline = output.indexOf("\n");
          if (newline >= 0) {
            const port = Number.parseInt(output.slice(0, newline).trim(), 10);
            if (!child.pid || !Number.isInteger(port)) {
              reject(new Error(`Unexpected child port output: ${output}`));
              return;
            }
            resolve({ child, pid: child.pid, port });
          }
        });
      });

    const isProcessAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    const runLaunchScriptInTempHome = async (input: {
      readonly homeDir: string;
      readonly target: {
        readonly alias: string;
        readonly hostname: string;
        readonly username: string | null;
        readonly port: number | null;
      };
      readonly runnerScript: string;
      readonly statePid?: number;
      readonly statePort?: number;
      readonly stateManaged?: string;
      readonly runtimeJson?: {
        readonly pid: number;
        readonly port: number;
        readonly origin: string;
      };
    }) => {
      const stateDir = NodePath.join(
        input.homeDir,
        ".t3",
        "ssh-launch",
        remoteStateKey(input.target),
      );
      NodeFS.mkdirSync(stateDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(stateDir, "run-t3.sh"), `${input.runnerScript}\n`, {
        mode: 0o700,
      });
      if (input.statePid !== undefined) {
        NodeFS.writeFileSync(NodePath.join(stateDir, "pid"), `${input.statePid}\n`);
      }
      if (input.statePort !== undefined) {
        NodeFS.writeFileSync(NodePath.join(stateDir, "port"), `${input.statePort}\n`);
      }
      if (input.stateManaged !== undefined) {
        NodeFS.writeFileSync(NodePath.join(stateDir, "managed"), `${input.stateManaged}\n`);
      }
      if (input.runtimeJson !== undefined) {
        const userdataDir = NodePath.join(input.homeDir, ".t3", "userdata");
        NodeFS.mkdirSync(userdataDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(userdataDir, "server-runtime.json"),
          JSON.stringify(input.runtimeJson),
        );
      }

      const stateKey = remoteStateKey(input.target);
      const launchScript = buildRemoteLaunchScript({
        nodeEngineRange: "",
      });
      const result = await new Promise<{
        readonly status: number | null;
        readonly stdout: string;
        readonly stderr: string;
      }>((resolve, reject) => {
        const shell = NodeChildProcess.spawn("/bin/sh", ["-s", "--", stateKey], {
          stdio: ["pipe", "pipe", "pipe"],
          env: {
            ...process.env,
            HOME: input.homeDir,
            PATH: `${NodePath.dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          },
        });
        let stdout = "";
        let stderr = "";
        shell.stdout.setEncoding("utf8");
        shell.stderr.setEncoding("utf8");
        shell.stdout.on("data", (chunk: string) => {
          stdout += chunk;
        });
        shell.stderr.on("data", (chunk: string) => {
          stderr += chunk;
        });
        shell.once("error", reject);
        shell.once("close", (status) => resolve({ status, stdout, stderr }));
        shell.stdin.end(launchScript);
      });
      assert.equal(result.status, 0, `launch script failed: ${result.stderr}`);
      const jsonLine = result.stdout
        .trim()
        .split("\n")
        .findLast((line) => line.startsWith("{"));
      assert.isDefined(jsonLine, `expected JSON output, got: ${result.stdout}`);
      return {
        parsed: JSON.parse(jsonLine) as { remotePort: number; serverKind: string },
        stateDir,
      };
    };

    it("reuses its own live managed server without killing it when server-runtime.json matches", async () => {
      const homeDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-ssh-reconnect-"));
      const managed = await startReadyHttpChild();
      try {
        const target = {
          alias: "studio-a",
          hostname: "studio-a.example",
          username: "dev",
          port: 22,
        };
        const runnerScript = buildRemoteT3RunnerScript({ nodeEngineRange: "" });
        const { parsed, stateDir } = await runLaunchScriptInTempHome({
          homeDir,
          target,
          runnerScript,
          statePid: managed.pid,
          statePort: managed.port,
          stateManaged: "managed",
          runtimeJson: {
            pid: managed.pid,
            port: managed.port,
            origin: `http://127.0.0.1:${managed.port}`,
          },
        });
        assert.deepEqual(parsed, { remotePort: managed.port, serverKind: "managed" });
        assert.isTrue(isProcessAlive(managed.pid), "managed server should stay alive on reconnect");
        assert.equal(
          NodeFS.readFileSync(NodePath.join(stateDir, "managed"), "utf8").trim(),
          "managed",
        );
      } finally {
        managed.child.kill("SIGKILL");
        NodeFS.rmSync(homeDir, { recursive: true, force: true });
      }
    });

    it("stops only a distinct stale managed process when an external server owns server-runtime.json", async () => {
      const homeDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-ssh-external-"));
      const oldManaged = await startReadyHttpChild();
      const external = await startReadyHttpChild();
      try {
        const target = {
          alias: "studio-b",
          hostname: "studio-b.example",
          username: "dev",
          port: 22,
        };
        const runnerScript = buildRemoteT3RunnerScript({ nodeEngineRange: "" });
        const { parsed, stateDir } = await runLaunchScriptInTempHome({
          homeDir,
          target,
          runnerScript,
          statePid: oldManaged.pid,
          statePort: oldManaged.port,
          stateManaged: "managed",
          runtimeJson: {
            pid: external.pid,
            port: external.port,
            origin: `http://127.0.0.1:${external.port}`,
          },
        });
        assert.deepEqual(parsed, { remotePort: external.port, serverKind: "external" });
        assert.isTrue(isProcessAlive(external.pid), "external server must not be killed");
        assert.isFalse(isProcessAlive(oldManaged.pid), "stale managed server should be stopped");
        assert.equal(
          NodeFS.readFileSync(NodePath.join(stateDir, "managed"), "utf8").trim(),
          "external",
        );
      } finally {
        oldManaged.child.kill("SIGKILL");
        external.child.kill("SIGKILL");
        NodeFS.rmSync(homeDir, { recursive: true, force: true });
      }
    });

    it("never kills an external server when PID_FILE is empty while MANAGED_FILE still says managed", async () => {
      const homeDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-ssh-empty-pid-"));
      const external = await startReadyHttpChild();
      try {
        const target = {
          alias: "studio-c",
          hostname: "studio-c.example",
          username: "dev",
          port: 22,
        };
        const runnerScript = buildRemoteT3RunnerScript({ nodeEngineRange: "" });
        const { parsed, stateDir } = await runLaunchScriptInTempHome({
          homeDir,
          target,
          runnerScript,
          stateManaged: "managed",
          runtimeJson: {
            pid: external.pid,
            port: external.port,
            origin: `http://127.0.0.1:${external.port}`,
          },
        });
        assert.deepEqual(parsed, { remotePort: external.port, serverKind: "external" });
        assert.isTrue(
          isProcessAlive(external.pid),
          "independent external server must remain alive when PID_FILE is missing",
        );
        assert.equal(
          NodeFS.readFileSync(NodePath.join(stateDir, "managed"), "utf8").trim(),
          "external",
        );
      } finally {
        external.child.kill("SIGKILL");
        NodeFS.rmSync(homeDir, { recursive: true, force: true });
      }
    });
  });
});
