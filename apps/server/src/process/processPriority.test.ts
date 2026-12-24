// @effect-diagnostics nodeBuiltinImport:off - Compares against the host's own priority constants.
import * as NodeOS from "node:os";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import { GlobalFlag } from "effect/unstable/cli";
import { NetService } from "@t3tools/shared/Net";

import { runServerCommand } from "../cli/server.ts";
import { spawnAcpChildProcess } from "../provider/acp/sessionRuntime/processLifecycle.ts";
import { powershell, windowsJobCommand } from "../vibe/windowsJobs.ts";
import {
  type PriorityHost,
  ProcessPriorityHost,
  lowerJobPriority,
  raiseServerPriority,
} from "./processPriority.ts";

const { PRIORITY_ABOVE_NORMAL, PRIORITY_BELOW_NORMAL } = NodeOS.constants.priority;

/** Records what would be set. Nothing here touches a real process's priority. */
const recordingHost = (windows: boolean, refuse = false) => {
  const set: Array<readonly [pid: number, priority: number]> = [];
  const warnings: string[] = [];
  const host: PriorityHost = {
    windows,
    setPriority: (pid, priority) => {
      if (refuse) throw new Error("access denied");
      set.push([pid, priority]);
    },
    warn: (message) => warnings.push(message),
  };
  return { host, set, warnings };
};

const emptyStartServices = Layer.mergeAll(
  Layer.succeed(GlobalFlag.LogLevel, Option.none()),
  Layer.succeed(FileSystem.FileSystem, {} as never),
  Layer.succeed(Path.Path, {} as never),
  Layer.succeed(NetService, {} as never),
);

const spawnAgent = (pid: number) =>
  Effect.gen(function* () {
    return yield* spawnAcpChildProcess({
      options: { spawn: { command: process.execPath, args: ["--version"], env: {} } } as never,
      spawner: { spawn: () => Effect.succeed({ pid }) } as never,
      runtimeScope: yield* Scope.make(),
    });
  });

describe("process priorities", () => {
  // The relaunch after an update starts the server with this same command.
  it.effect("a Windows server start puts the server above the agents it spawns", () =>
    Effect.gen(function* () {
      const { host, set, warnings } = recordingHost(true);
      yield* Effect.gen(function* () {
        // Empty services end the start right after the priority is set, before a server runs.
        const started = yield* runServerCommand({} as never).pipe(
          Effect.provide(emptyStartServices),
          Effect.exit,
        );
        assert.isTrue(Exit.isFailure(started));
        yield* spawnAgent(4242);
      }).pipe(Effect.provideService(ProcessPriorityHost, host));
      assert.deepStrictEqual(set, [
        [0, PRIORITY_ABOVE_NORMAL],
        [4242, PRIORITY_BELOW_NORMAL],
      ]);
      assert.isBelow(PRIORITY_ABOVE_NORMAL, PRIORITY_BELOW_NORMAL);
      assert.isEmpty(warnings);
    }),
  );

  // Raising a priority takes an administrator there; lowering a job does not.
  it.effect("other systems lower the agents and leave the server alone", () =>
    Effect.gen(function* () {
      const { host, set } = recordingHost(false);
      yield* Effect.all([raiseServerPriority, spawnAgent(4242)]).pipe(
        Effect.provideService(ProcessPriorityHost, host),
      );
      assert.deepStrictEqual(set, [[4242, PRIORITY_BELOW_NORMAL]]);
    }),
  );

  it.effect("a refused priority is logged and nothing else changes", () =>
    Effect.gen(function* () {
      const { host, warnings } = recordingHost(true, true);
      const child = yield* Effect.andThen(raiseServerPriority, spawnAgent(4242)).pipe(
        Effect.provideService(ProcessPriorityHost, host),
      );
      assert.strictEqual(Number(child.pid), 4242);
      assert.deepStrictEqual(warnings, [
        "Could not set the priority of the server: access denied",
        "Could not set the priority of process 4242: access denied",
      ]);
    }),
  );

  it("leaves a tracked launch to its wrapper, which starts the job below normal", () => {
    const { host, set } = recordingHost(true);
    const wrapped = windowsJobCommand(
      { command: "C:\\tools\\agent.exe", args: [], shell: false },
      {},
    );
    assert.strictEqual(wrapped.command, powershell);
    lowerJobPriority(wrapped, 4242, host);
    // A spawn that failed has no process to lower; pid 0 would mean the server itself.
    lowerJobPriority({ command: "agent.exe" }, undefined, host);
    lowerJobPriority({ command: "agent.exe" }, 0, host);
    assert.isEmpty(set);
    const script = Buffer.from(wrapped.args.at(-1) ?? "", "base64").toString("utf16le");
    // CREATE_SUSPENDED | BELOW_NORMAL_PRIORITY_CLASS
    assert.include(script, "CreateProcess(null, c, Z, Z, true, 0x4004u,");
  });
});
