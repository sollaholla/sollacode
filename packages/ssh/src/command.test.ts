import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/unstable/process";

import {
  baseSshArgs,
  buildSshHostSpec,
  collectProcessOutput,
  getLastNonEmptyOutputLine,
  parseSshResolveOutput,
  resolveRemoteT3CliPackageSpec,
  resolveSshTarget,
  runSshCommand,
} from "./command.ts";
import { SshCommandError, SshInvalidTargetError } from "./errors.ts";

const encoder = new TextEncoder();

const makeFailedProcess = (input: { readonly stdout: string; readonly stderr?: string }) => {
  const stdoutStream = Stream.make(encoder.encode(input.stdout));
  const stderrStream = input.stderr ? Stream.make(encoder.encode(input.stderr)) : Stream.empty;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: stdoutStream,
    stderr: stderrStream,
    all: Stream.empty,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

const makeNeverFinishingProcess = () => {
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
        finish?.(ChildProcessSpawner.ExitCode(143));
      }),
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

describe("ssh command", () => {
  it.effect("parses resolved ssh config output into a target", () =>
    Effect.sync(() => {
      assert.deepEqual(
        parseSshResolveOutput(
          "devbox",
          ["hostname devbox.example.com", "user julius", "port 2222", ""].join("\n"),
        ),
        {
          alias: "devbox",
          hostname: "devbox.example.com",
          username: "julius",
          port: 2222,
        },
      );
    }),
  );

  it.effect("builds interactive ssh args without forcing batch mode", () =>
    Effect.sync(() => {
      assert.deepEqual(
        baseSshArgs(
          {
            alias: "devbox",
            hostname: "devbox.example.com",
            username: "julius",
            port: 2222,
          },
          { batchMode: "no" },
        ),
        ["-o", "BatchMode=no", "-o", "ConnectTimeout=10", "-p", "2222"],
      );
    }),
  );

  it.effect("resolves the remote t3 package spec from the desktop release channel", () =>
    Effect.sync(() => {
      assert.equal(
        resolveRemoteT3CliPackageSpec({
          appVersion: "0.0.17",
          releaseChannel: "latest",
        }),
        "t3@0.0.17",
      );
      assert.equal(
        resolveRemoteT3CliPackageSpec({
          appVersion: "0.0.17-nightly.20260415.44",
          releaseChannel: "nightly",
        }),
        "t3@0.0.17-nightly.20260415.44",
      );
      assert.equal(
        resolveRemoteT3CliPackageSpec({
          appVersion: "0.0.0-dev",
          releaseChannel: "nightly",
          isDevelopment: true,
        }),
        "t3@nightly",
      );
      assert.equal(
        resolveRemoteT3CliPackageSpec({
          appVersion: "0.0.0-dev",
          releaseChannel: "latest",
          isDevelopment: true,
        }),
        "t3@nightly",
      );
    }),
  );

  it.effect("reads the last non-empty ssh output line", () =>
    Effect.sync(() => {
      assert.equal(
        getLastNonEmptyOutputLine(
          ["Welcome to the host", "", '{"credential":"pairing-token"}', ""].join("\n"),
        ),
        '{"credential":"pairing-token"}',
      );
    }),
  );

  it.effect("includes stdout in non-zero command failures when stderr is empty", () => {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeFailedProcess({ stdout: "Pairing token creation failed\n" })),
    );
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const processLayer = Layer.mergeAll(NodeServices.layer, spawnerLayer);

    return Effect.gen(function* () {
      const result = yield* Effect.result(
        runSshCommand(
          {
            alias: "devbox",
            hostname: "devbox.example.com",
            username: "julius",
            port: 2222,
          },
          { remoteCommandArgs: ["sh", "-s"] },
        ),
      );

      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.instanceOf(result.failure, SshCommandError);
        assert.equal(result.failure.message, "Pairing token creation failed");
        assert.equal(result.failure.stdout, "Pairing token creation failed\n");
        assert.equal(result.failure.stderr, "");
      }
    }).pipe(Effect.provide(processLayer));
  });

  it.effect("redacts credentials from stdout in non-zero command failures", () => {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeFailedProcess({ stdout: '{"credential":"pairing-secret"}\n' })),
    );
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const processLayer = Layer.mergeAll(NodeServices.layer, spawnerLayer);

    return Effect.gen(function* () {
      const result = yield* Effect.result(
        runSshCommand(
          {
            alias: "devbox",
            hostname: "devbox.example.com",
            username: "julius",
            port: 2222,
          },
          { remoteCommandArgs: ["sh", "-s"] },
        ),
      );

      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.instanceOf(result.failure, SshCommandError);
        assert.equal(result.failure.message, '{"credential":"[redacted]"}');
        assert.equal(result.failure.stdout, '{"credential":"[redacted]"}\n');
      }
    }).pipe(Effect.provide(processLayer));
  });

  it.effect("fails commands that never finish", () => {
    const spawner = ChildProcessSpawner.make(() => Effect.succeed(makeNeverFinishingProcess()));
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const processLayer = Layer.mergeAll(NodeServices.layer, spawnerLayer, TestClock.layer());

    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.result(
          runSshCommand(
            {
              alias: "devbox",
              hostname: "devbox.example.com",
              username: "julius",
              port: 2222,
            },
            { timeoutMs: 1 },
          ),
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.millis(1));

      const result = yield* Fiber.join(fiber);

      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.include(result.failure.message, "SSH command timed out after 1ms.");
      }
    }).pipe(Effect.provide(processLayer));
  });

  it.effect(
    "rejects leading-dash targets to prevent SSH option injection and inserts '--' before hostSpec",
    () => {
      const spawned: Array<{
        readonly args: ReadonlyArray<string>;
        readonly env?: Record<string, string | undefined> | undefined;
      }> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (command._tag === "StandardCommand") {
          spawned.push({ args: command.args, env: command.options.env });
        }
        return Effect.succeed({
          ...makeFailedProcess({ stdout: "ok\n" }),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        });
      });
      const processLayer = Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

      return Effect.gen(function* () {
        assert.throws(
          () =>
            buildSshHostSpec({
              alias: "-oProxyCommand=id",
              hostname: "-oProxyCommand=id",
              username: null,
              port: null,
            }),
          /must not start with '-'/u,
        );
        assert.throws(
          () =>
            buildSshHostSpec({
              alias: "devbox",
              hostname: "devbox.example.com",
              username: "-oLocalCommand=id",
              port: null,
            }),
          /must not start with '-'/u,
        );

        const injectedResolve = yield* Effect.result(resolveSshTarget("-oProxyCommand=id"));
        assert.isTrue(Result.isFailure(injectedResolve));
        if (Result.isFailure(injectedResolve)) {
          assert.instanceOf(injectedResolve.failure, SshInvalidTargetError);
        }
        assert.equal(spawned.length, 0);

        const previousAuthToken = process.env.T3CODE_AUTH_TOKEN;
        process.env.T3CODE_AUTH_TOKEN = "sentinel-auth-secret";
        try {
          yield* runSshCommand(
            {
              alias: "devbox",
              hostname: "devbox.example.com",
              username: "me",
              port: 2222,
            },
            { remoteCommandArgs: ["echo", "ok"] },
          );
        } finally {
          if (previousAuthToken === undefined) {
            delete process.env.T3CODE_AUTH_TOKEN;
          } else {
            process.env.T3CODE_AUTH_TOKEN = previousAuthToken;
          }
        }

        assert.equal(spawned.length, 1);
        const args = spawned[0]!.args;
        const hostIdx = args.indexOf("me@devbox");
        assert.isAbove(hostIdx, 0);
        assert.equal(args[hostIdx - 1], "--");
        assert.equal(spawned[0]!.env?.T3CODE_AUTH_TOKEN, undefined);
      }).pipe(Effect.provide(processLayer));
    },
  );

  it.effect("redacts credentials and bounds length in stderr on non-zero command failures", () => {
    const oversizedStderr =
      '{"pairingToken":"secret-stderr-token"} Authorization: Bearer secret-bearer https://host.example/pair?token=secret-query ' +
      "x".repeat(5_000);
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeFailedProcess({ stdout: "", stderr: oversizedStderr })),
    );
    const processLayer = Layer.mergeAll(
      NodeServices.layer,
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

    return Effect.gen(function* () {
      const result = yield* Effect.result(
        runSshCommand(
          {
            alias: "devbox",
            hostname: "devbox.example.com",
            username: "me",
            port: 2222,
          },
          { remoteCommandArgs: ["sh", "-s"] },
        ),
      );

      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.instanceOf(result.failure, SshCommandError);
        assert.notInclude(result.failure.stderr, "secret-stderr-token");
        assert.notInclude(result.failure.stderr, "secret-bearer");
        assert.notInclude(result.failure.stderr, "secret-query");
        assert.notInclude(result.failure.message, "secret-stderr-token");
        assert.include(result.failure.stderr, '"pairingToken":"[redacted]"');
        assert.include(result.failure.stderr, "Bearer [redacted]");
        assert.include(result.failure.stderr, "?token=[redacted]");
        assert.include(result.failure.stderr, "\n[truncated]");
        assert.isAtMost(result.failure.stderr.length, 4_020);
      }
    }).pipe(Effect.provide(processLayer));
  });

  it.effect("bounds collected process output to the configured character cap", () =>
    Effect.gen(function* () {
      const stream = Stream.make(
        encoder.encode("aaaa"),
        encoder.encode("bbbb"),
        encoder.encode("cccc"),
      );
      const collected = yield* collectProcessOutput(stream, 6);
      assert.equal(collected, "aaaabb");
    }),
  );
});
