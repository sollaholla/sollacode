// @effect-diagnostics nodeBuiltinImport:off - Moves and removes real folders in a temp directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import {
  resolveVibeDirectoryOnce,
  VIBE_DIRECTORY_REUSE_MS,
  type VibeResolvedDirectories,
} from "./vibeRepository.ts";

const allowed = () => false;

const inTempFolder = <A, E>(body: (root: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-folders-"))),
    ),
    body,
    (root) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
  );

describe("resolveVibeDirectoryOnce", () => {
  it.effect("sees a moved or removed folder in the next pass, and after 2 s in the same one", () =>
    inTempFolder((root) =>
      Effect.gen(function* () {
        const [first, second, link] = ["first", "second", "link"].map((name) =>
          NodePath.join(root, name),
        ) as [string, string, string];
        NodeFS.mkdirSync(first);
        NodeFS.mkdirSync(second);
        NodeFS.symlinkSync(first, link);
        const pass: VibeResolvedDirectories = new Map();
        const nextPass = Effect.suspend(() => resolveVibeDirectoryOnce(link, allowed, new Map()));
        const samePass = resolveVibeDirectoryOnce(link, allowed, pass);
        assert.strictEqual(yield* samePass, first);

        NodeFS.unlinkSync(link);
        NodeFS.symlinkSync(second, link);
        assert.strictEqual(yield* samePass, first);
        assert.strictEqual(yield* nextPass, second);
        assert.strictEqual(yield* resolveVibeDirectoryOnce(link, allowed, undefined), second);

        yield* TestClock.adjust(Duration.millis(VIBE_DIRECTORY_REUSE_MS));
        assert.strictEqual(yield* samePass, second);

        NodeFS.rmdirSync(second);
        assert.isNull(yield* nextPass);
        yield* TestClock.adjust(Duration.millis(VIBE_DIRECTORY_REUSE_MS));
        assert.isNull(yield* samePass);
      }),
    ),
  );

  it.effect("finds a folder that appears during the pass", () =>
    inTempFolder((root) =>
      Effect.gen(function* () {
        const folder = NodePath.join(root, "new");
        const pass: VibeResolvedDirectories = new Map();
        assert.isNull(yield* resolveVibeDirectoryOnce(folder, allowed, pass));
        NodeFS.mkdirSync(folder);
        assert.strictEqual(yield* resolveVibeDirectoryOnce(folder, allowed, pass), folder);
      }),
    ),
  );

  it.effect("never remembers a folder Vibe may not use", () =>
    inTempFolder((root) =>
      Effect.gen(function* () {
        const pass: VibeResolvedDirectories = new Map();
        assert.isNull(yield* resolveVibeDirectoryOnce(root, (path) => path === root, pass));
        assert.strictEqual(pass.size, 0);
      }),
    ),
  );
});
