// @effect-diagnostics nodeBuiltinImport:off - Test exercises host filesystem browser-artifact retention directly.
// @effect-diagnostics globalDate:off - Test sets deterministic historical mtimes for age sweeps.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  planBrowserArtifactSweep,
  sweepBrowserArtifacts,
  type BrowserArtifactEntry,
} from "./browserArtifactsRetention.ts";

const DAY = 24 * 60 * 60 * 1_000;
const MB = 1024 * 1024;
const NOW = 100 * DAY;
const policy = { nowMs: NOW, maxAgeMs: 7 * DAY, maxTotalBytes: 100 * MB, minAgeMs: DAY };

const file = (name: string, ageMs: number, sizeMb: number): BrowserArtifactEntry => ({
  path: name,
  sizeBytes: sizeMb * MB,
  modifiedAtMs: NOW - ageMs,
});

const names = (entries: ReadonlyArray<BrowserArtifactEntry>) => entries.map((entry) => entry.path);

describe("planBrowserArtifactSweep", () => {
  it("removes anything past the maximum age and keeps the rest", () => {
    const plan = planBrowserArtifactSweep(
      [file("old", 8 * DAY, 1), file("recent", 2 * DAY, 1)],
      policy,
    );
    expect(names(plan)).toEqual(["old"]);
  });

  it("removes the oldest first until the folder fits under the cap", () => {
    const plan = planBrowserArtifactSweep(
      [file("a", 6 * DAY, 60), file("b", 4 * DAY, 60), file("c", 2 * DAY, 60)],
      policy,
    );
    expect(names(plan)).toEqual(["a", "b"]);
  });

  it("never touches a file younger than the minimum age, even over the cap", () => {
    const plan = planBrowserArtifactSweep(
      [file("just-written", DAY / 2, 500), file("older", 3 * DAY, 10)],
      policy,
    );
    expect(names(plan)).toEqual(["older"]);
  });

  it("does not count expired files twice when deciding how much to trim", () => {
    const plan = planBrowserArtifactSweep(
      [file("expired", 9 * DAY, 90), file("keep-1", 3 * DAY, 60), file("keep-2", 2 * DAY, 30)],
      policy,
    );
    expect(names(plan)).toEqual(["expired"]);
  });
});

describe("sweepBrowserArtifacts", () => {
  it.live("recursively sweeps nested expired subdirs, prunes empty dirs, and skips symlinks", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-browser-artifacts-")),
      );
      const outside = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-browser-outside-")),
      );
      try {
        const nestedExpiredDir = NodePath.join(root, "recordings", "2026-01");
        const nestedFreshDir = NodePath.join(root, "screenshots", "recent");
        yield* Effect.promise(() => NodeFSP.mkdir(nestedExpiredDir, { recursive: true }));
        yield* Effect.promise(() => NodeFSP.mkdir(nestedFreshDir, { recursive: true }));

        const oldFile = NodePath.join(nestedExpiredDir, "old.png");
        const freshFile = NodePath.join(nestedFreshDir, "fresh.png");
        const outsideFile = NodePath.join(outside, "keep.txt");
        yield* Effect.promise(() => NodeFSP.writeFile(oldFile, "old-bytes"));
        yield* Effect.promise(() => NodeFSP.writeFile(freshFile, "fresh-bytes"));
        yield* Effect.promise(() => NodeFSP.writeFile(outsideFile, "keep"));
        yield* Effect.promise(() =>
          NodeFSP.symlink(outside, NodePath.join(root, "linked-outside")),
        );

        const now = yield* DateTime.now;
        const expiredTime = DateTime.toDate(DateTime.subtract(now, { days: 10 }));
        yield* Effect.promise(() => NodeFSP.utimes(oldFile, expiredTime, expiredTime));

        const result = yield* sweepBrowserArtifacts({ artifactsDir: root });
        expect(result.removedFiles).toBe(1);
        expect(result.scannedFiles).toBe(2);

        const oldExists = yield* Effect.promise(() =>
          NodeFSP.access(oldFile).then(
            () => true,
            () => false,
          ),
        );
        const emptySubdirExists = yield* Effect.promise(() =>
          NodeFSP.access(NodePath.join(root, "recordings")).then(
            () => true,
            () => false,
          ),
        );
        const freshExists = yield* Effect.promise(() =>
          NodeFSP.access(freshFile).then(
            () => true,
            () => false,
          ),
        );
        const outsideContents = yield* Effect.promise(() => NodeFSP.readFile(outsideFile, "utf8"));

        expect(oldExists).toBe(false);
        expect(emptySubdirExists).toBe(false);
        expect(freshExists).toBe(true);
        expect(outsideContents).toBe("keep");
      } finally {
        yield* Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true }));
        yield* Effect.promise(() => NodeFSP.rm(outside, { recursive: true, force: true }));
      }
    }),
  );
});
