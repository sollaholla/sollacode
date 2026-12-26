// @effect-diagnostics nodeBuiltinImport:off - The stop tests need a real process to signal.
import * as NodeChildProcess from "node:child_process";
import * as NodeNet from "node:net";

import { it as effectIt } from "@effect/vitest";
import { PreviewStopLocalServerError } from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Net from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import { expect } from "vite-plus/test";

import { recordServerTrace } from "../observability/serverTrace.test-fixture.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as PortScanner from "./PortScanner.ts";
const TestProcessRunner = Layer.succeed(ProcessRunner.ProcessRunner, {
  run: (input) =>
    Effect.fail(
      new ProcessRunner.ProcessSpawnError({
        command: input.command,
        argumentCount: input.args.length,
        cwd: input.cwd,
        cause: PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          description: "PowerShell is not installed in the test environment",
        }),
      }),
    ),
});

const makeProbeFailureLayer = (
  run: ProcessRunner.ProcessRunner["Service"]["run"],
  platform: "linux" | "darwin" = "linux",
) =>
  PortScanner.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ProcessRunner.ProcessRunner, { run }),
        Layer.succeed(Net.NetService, {
          canListenOnHost: () => Effect.succeed(true),
          isPortAvailableOnLoopback: () => Effect.succeed(true),
          reserveLoopbackPort: () => Effect.succeed(40_000),
          findAvailablePort: (preferred) => Effect.succeed(preferred),
        }),
        Layer.succeed(HostProcessPlatform, platform),
      ),
    ),
  );

const TestPortDiscoveryLive = PortScanner.layer.pipe(
  Layer.provide(
    Layer.mergeAll(TestProcessRunner, Net.layer, Layer.succeed(HostProcessPlatform, "win32")),
  ),
);

const openServer = (port: number): Effect.Effect<NodeNet.Server | null> =>
  Effect.callback((resume) => {
    const server = NodeNet.createServer();
    server.once("error", () => {
      resume(Effect.succeed(null));
    });
    server.listen(port, "127.0.0.1", () => {
      resume(Effect.succeed(server));
    });
    return Effect.sync(() => {
      server.close();
    });
  });

const closeServer = (server: NodeNet.Server): Effect.Effect<void> =>
  Effect.callback((resume) => {
    server.close(() => resume(Effect.void));
  });

const openCommonDevServer = Effect.fn("PortScannerTest.openCommonDevServer")(function* (
  ports: ReadonlyArray<number>,
) {
  for (const port of ports) {
    const server = yield* openServer(port);
    if (server !== null) return { port, server };
  }
  return yield* Effect.die(
    new Error("No common development port was available for the preview scanner test"),
  );
});

const commonDevServer = Effect.acquireRelease(
  openCommonDevServer(PortScanner.COMMON_DEV_PORTS),
  ({ server }) => closeServer(server),
);

/**
 * Integration tests against a real TCP listener. We provide the Windows host
 * platform so the tests exercise the TCP-probe fallback without depending on
 * `lsof` being installed.
 */
effectIt.layer(TestPortDiscoveryLive)("PortDiscovery integration (TCP probe fallback)", (it) => {
  it.effect(
    "scan() returns a server we just opened on a curated dev port",
    Effect.fn("PortScannerTest.scanFindsCommonDevServer")(function* () {
      const { port } = yield* commonDevServer;
      const scanner = yield* PortScanner.PortDiscovery;
      const result = yield* scanner.scan();
      const found = result.find((server) => server.port === port);
      expect(found).toBeDefined();
      expect(found?.host).toBe("localhost");
    }),
  );

  it.effect(
    "retain drives an immediate broadcast to subscribers",
    Effect.fn("PortScannerTest.retainBroadcastsImmediately")(function* () {
      const { port } = yield* commonDevServer;
      const received: number[] = [];
      const scanner = yield* PortScanner.PortDiscovery;
      yield* scanner.subscribe((servers) =>
        Effect.sync(() => {
          for (const server of servers) received.push(server.port);
        }),
      );
      yield* scanner.retain;
      expect(received).toContain(port);
    }),
  );
});

effectIt("does not swallow process probe defects", () =>
  Effect.gen(function* () {
    const defect = new Error("unexpected process probe defect");
    const layer = makeProbeFailureLayer(() => Effect.die(defect));

    const exit = yield* Effect.flatMap(PortScanner.PortDiscovery, (scanner) => scanner.scan()).pipe(
      Effect.provide(layer),
      Effect.exit,
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.hasDies(exit.cause)).toBe(true);
      expect(Cause.squash(exit.cause)).toBe(defect);
    }
  }),
);

effectIt("the trace log keeps a poll that swallowed a scan failure", () =>
  Effect.gen(function* () {
    const { records, traced } = yield* recordServerTrace;
    yield* Effect.flatMap(PortScanner.PortDiscovery, (scanner) => scanner.retain).pipe(
      Effect.scoped,
      Effect.provide(makeProbeFailureLayer(() => Effect.die(new Error("probe defect")))),
      traced,
    );
    const polls = records.filter((record) => record.name === "PortDiscovery.pollTick");
    expect(polls).toHaveLength(1);
    expect(polls[0]?.exit._tag).toBe("Success");
    expect(polls[0]?.events.map((event) => event.name)).toEqual([
      expect.stringContaining("preview port scan failed"),
    ]);
  }),
);

effectIt("does not swallow process probe interruption", () =>
  Effect.gen(function* () {
    const layer = makeProbeFailureLayer(() => Effect.interrupt);

    const exit = yield* Effect.flatMap(PortScanner.PortDiscovery, (scanner) => scanner.scan()).pipe(
      Effect.provide(layer),
      Effect.exit,
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    }
  }),
);

const spawnIdleChild = (ignoreTerm: boolean) => {
  const child = NodeChildProcess.spawn(
    process.execPath,
    [
      "-e",
      `${ignoreTerm ? "process.on('SIGTERM', () => {});" : ""}process.stdout.write('ready');setInterval(() => {}, 1000);`,
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  const ready = new Promise<void>((resolve) => child.stdout?.once("data", () => resolve()));
  return { child, ready };
};

/** A scanner whose `lsof` reports `pid` listening on `port`, and `ps` names it. */
const makeListenerLayer = (port: number, pid: number) =>
  makeProbeFailureLayer((input) => {
    const stdout =
      input.command === "lsof" && input.args.includes("-sTCP:LISTEN")
        ? `p${pid}\ncnode\nn127.0.0.1:${port}\n`
        : input.command === "ps" && input.args.includes("eww")
          ? `${pid} node /work/demo-app/server.mjs PATH=/usr/bin SOLLA_THREAD_ID=thread-demo\n`
          : input.command === "ps"
            ? `${pid} node /work/demo-app/server.mjs\n`
            : "";
    return Effect.succeed({
      stdout,
      stderr: "",
      code: 0 as ProcessRunner.ProcessRunOutput["code"],
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
    });
  });

const stopWith = (port: number, pid: number, request: { port: number; pid: number }) =>
  Effect.flatMap(PortScanner.PortDiscovery, (scanner) => scanner.stop(request)).pipe(
    Effect.provide(makeListenerLayer(port, pid)),
    Effect.exit,
  );

effectIt.live("names a listener from its command line", () =>
  Effect.gen(function* () {
    const servers = yield* Effect.flatMap(PortScanner.PortDiscovery, (scanner) =>
      scanner.scan(),
    ).pipe(Effect.provide(makeListenerLayer(4310, 424242)));
    expect(servers).toMatchObject([
      {
        port: 4310,
        pid: 424242,
        label: "server",
        project: "demo-app",
        stoppable: true,
        startedByThreadId: "thread-demo",
      },
    ]);
  }),
);

effectIt.live("stops a listener with SIGTERM", () =>
  Effect.gen(function* () {
    const { child, ready } = spawnIdleChild(false);
    try {
      yield* Effect.promise(() => ready);
      const pid = child.pid!;
      const exit = yield* stopWith(4311, pid, { port: 4311, pid });
      expect(exit).toEqual(Exit.succeed({ forced: false }));
      expect(child.exitCode !== null || child.signalCode !== null || !isAlive(pid)).toBe(true);
    } finally {
      child.kill("SIGKILL");
    }
  }),
);

effectIt.live(
  "kills a listener that ignores SIGTERM",
  () =>
    Effect.gen(function* () {
      const { child, ready } = spawnIdleChild(true);
      try {
        yield* Effect.promise(() => ready);
        const pid = child.pid!;
        const exit = yield* stopWith(4312, pid, { port: 4312, pid });
        expect(exit).toEqual(Exit.succeed({ forced: true }));
        expect(isAlive(pid)).toBe(false);
      } finally {
        child.kill("SIGKILL");
      }
    }),
  15_000,
);

effectIt.live("stops a macOS launch agent through launchd so KeepAlive cannot restart it", () =>
  Effect.gen(function* () {
    const { child, ready } = spawnIdleChild(true);
    const bootouts: Array<ReadonlyArray<string>> = [];
    try {
      yield* Effect.promise(() => ready);
      const pid = child.pid!;
      const output = (stdout: string) =>
        Effect.succeed({
          stdout,
          stderr: "",
          code: 0 as ProcessRunner.ProcessRunOutput["code"],
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
        });
      const layer = makeProbeFailureLayer((input) => {
        if (input.command === "launchctl" && input.args[0] === "list") {
          return output(
            `PID\tStatus\tLabel\n-\t0\tcom.example.idle\n${pid}\t0\tcom.example.beats\n`,
          );
        }
        if (input.command === "launchctl" && input.args[0] === "bootout") {
          bootouts.push(input.args);
          // launchd stops the job; the child ignores SIGTERM, so only this ends it.
          child.kill("SIGKILL");
          return output("");
        }
        return output(
          input.command === "lsof" && input.args.includes("-sTCP:LISTEN")
            ? `p${pid}\ncPython\nn127.0.0.1:4315\n`
            : "",
        );
      }, "darwin");
      const exit = yield* Effect.flatMap(PortScanner.PortDiscovery, (scanner) =>
        scanner.stop({ port: 4315, pid }),
      ).pipe(Effect.provide(layer), Effect.exit);
      expect(exit).toEqual(Exit.succeed({ forced: false }));
      expect(bootouts).toHaveLength(1);
      expect(bootouts[0]?.[1]).toMatch(/^gui\/\d+\/com\.example\.beats$/u);
    } finally {
      child.kill("SIGKILL");
    }
  }),
);

effectIt.live("refuses a process that no longer holds the port, and Solla's own", () =>
  Effect.gen(function* () {
    const reasonOf = (exit: Exit.Exit<unknown, PreviewStopLocalServerError>) =>
      Exit.isFailure(exit)
        ? (Cause.squash(exit.cause) as PreviewStopLocalServerError).reason
        : null;
    expect(reasonOf(yield* stopWith(4313, 424242, { port: 4313, pid: 424243 }))).toBe(
      "not-listening",
    );
    expect(reasonOf(yield* stopWith(4314, process.pid, { port: 4314, pid: process.pid }))).toBe(
      "protected",
    );

    // System daemons and sibling Solla Code copies are marked stoppable: false
    // by withDetails and must be refused even when called directly via RPC.
    const output = (stdout: string) =>
      Effect.succeed({
        stdout,
        stderr: "",
        code: 0 as ProcessRunner.ProcessRunOutput["code"],
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
      });
    const protectedLayer = makeProbeFailureLayer((input) => {
      if (input.command === "lsof" && input.args.includes("-sTCP:LISTEN")) {
        return output(
          "p777001\ncControlCe\nn127.0.0.1:5000\np777002\ncSolla Code\nn127.0.0.1:5733\n",
        );
      }
      if (input.command === "ps") {
        return output(
          "777001 /System/Library/CoreServices/ControlCenter.app/Contents/MacOS/ControlCenter\n777002 /Applications/Solla Code.app/Contents/MacOS/Solla Code\n",
        );
      }
      return output("");
    }, "darwin");

    const systemExit = yield* Effect.flatMap(PortScanner.PortDiscovery, (scanner) =>
      scanner.stop({ port: 5000, pid: 777001 }),
    ).pipe(Effect.provide(protectedLayer), Effect.exit);
    expect(reasonOf(systemExit)).toBe("protected");

    const siblingSollaExit = yield* Effect.flatMap(PortScanner.PortDiscovery, (scanner) =>
      scanner.stop({ port: 5733, pid: 777002 }),
    ).pipe(Effect.provide(protectedLayer), Effect.exit);
    expect(reasonOf(siblingSollaExit)).toBe("protected");
  }),
);

effectIt.effect(
  "cold retain runs a single scan and getLatestOrScan reuses it without spawning duplicate scans",
  () =>
    Effect.gen(function* () {
      let lsofScanCount = 0;
      const output = (stdout: string) =>
        Effect.succeed({
          stdout,
          stderr: "",
          code: 0 as ProcessRunner.ProcessRunOutput["code"],
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
        });
      const singleScanLayer = makeProbeFailureLayer((input) => {
        if (input.command === "lsof" && input.args.includes("-sTCP:LISTEN")) {
          lsofScanCount += 1;
          return output("p888001\ncnode\nn127.0.0.1:4173\n");
        }
        if (input.command === "ps") {
          return output("888001 node vite.js --port 4173\n");
        }
        return output("");
      }, "darwin");

      yield* Effect.scoped(
        Effect.gen(function* () {
          const scanner = yield* PortScanner.PortDiscovery;
          const broadcasts: Array<ReadonlyArray<{ readonly port: number }>> = [];
          yield* scanner.subscribe((servers) =>
            Effect.sync(() => {
              broadcasts.push(servers);
            }),
          );
          yield* scanner.retain;
          const latest = yield* scanner.getLatestOrScan;
          expect(lsofScanCount).toBe(1);
          expect(broadcasts).toHaveLength(1);
          expect(latest.map((s) => s.port)).toEqual([4173]);
          expect(broadcasts[0]?.map((s) => s.port)).toEqual([4173]);
        }),
      ).pipe(Effect.provide(singleScanLayer));
    }),
);

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
