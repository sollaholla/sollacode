import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  OVERSIZED_TURN_INPUTS_DIR,
  removeOversizedTurnInputsForThread,
  writeOversizedTurnInputSpill,
} from "./oversizedTurnInputSpill.ts";

describe("oversizedTurnInputSpill", () => {
  it.effect(
    "contains traversal ThreadId and fileStem values strictly inside stateDir/oversized-turn-inputs and cleans them on thread deletion",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "solla-spill-test-" });
        const stateDir = path.join(sandbox, "state");
        const outsideMarker = path.join(sandbox, "outside.txt");
        yield* fs.makeDirectory(stateDir, { recursive: true });

        const traversalThreadId = ThreadId.make("../../outside");
        const written = yield* writeOversizedTurnInputSpill({
          stateDir,
          threadId: traversalThreadId,
          fileStem: "../../../pwn",
          text: "secret prompt payload",
        });

        const expectedRoot = yield* fs.realPath(path.join(stateDir, OVERSIZED_TURN_INPUTS_DIR));
        const actualReal = yield* fs.realPath(written);
        expect(actualReal.startsWith(`${expectedRoot}${path.sep}`)).toBe(true);
        expect(yield* fs.readFileString(written)).toBe("secret prompt payload");
        expect(yield* fs.exists(outsideMarker)).toBe(false);

        // Deleting the thread must delete its spilled prompt directory.
        yield* removeOversizedTurnInputsForThread({
          stateDir,
          threadId: traversalThreadId,
        });
        expect(yield* fs.exists(written)).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses to write through a symlinked thread directory or symlink target file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "solla-spill-symlink-" });
      const stateDir = path.join(sandbox, "state");
      const outsideDir = path.join(sandbox, "outside");
      const spillRoot = path.join(stateDir, OVERSIZED_TURN_INPUTS_DIR);
      yield* fs.makeDirectory(outsideDir, { recursive: true });
      yield* fs.makeDirectory(spillRoot, { recursive: true });

      const threadId = ThreadId.make("thread-symlink-escape");
      yield* fs.symlink(outsideDir, path.join(spillRoot, String(threadId)));

      const exit = yield* Effect.exit(
        writeOversizedTurnInputSpill({
          stateDir,
          threadId,
          fileStem: "msg-1",
          text: "must not escape",
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(yield* fs.readDirectory(outsideDir)).toEqual([]);

      // Cleanup removes only the symlink, preserving the external directory.
      yield* removeOversizedTurnInputsForThread({ stateDir, threadId });
      const outsideStat = yield* fs.stat(outsideDir);
      expect(outsideStat.type).toBe("Directory");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
