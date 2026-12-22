import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import { runCommand } from "../devices/deviceToolRuntime.ts";

// An unhandled pipe error fails the whole test run, as it ended the server on
// 2026-12-22: "Error: write EPIPE" with no application frames.
const MORE_THAN_A_PIPE_HOLDS = 1 << 20;

it.live("survives a helper being stopped while its input is still being written", () =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const helper = yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(
            process.execPath,
            ["-e", "process.stdout.write('up'); setInterval(() => {}, 1000)"],
            { stdin: Stream.make(new Uint8Array(MORE_THAN_A_PIPE_HOLDS)) },
          ),
        );
        yield* child.stdout.pipe(Stream.take(1), Stream.runDrain);
        return child;
      }),
    );
    expect(yield* helper.isRunning).toBe(false);
    // The late pipe error arrives on a following turn of the event loop.
    yield* Effect.promise(
      () => new Promise((resolve) => setImmediate(() => setImmediate(resolve))),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("returns a device tool's result when it exits without reading its input", () =>
  Effect.promise(async () => {
    const result = await runCommand(process.execPath, ["-e", "process.exit(0)"], {
      input: "x".repeat(MORE_THAN_A_PIPE_HOLDS),
    });
    expect(result.ok).toBe(true);
  }),
);
