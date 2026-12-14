// @effect-diagnostics nodeBuiltinImport:off - Exercise real filesystem probes in an isolated directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";

import {
  builderDiskPause,
  destinationFreeBytes,
  makeWorktreeBudget,
  withWorktreeDisk,
} from "./vibeStorage.ts";

const MiB = 1024 ** 2;
const request = { root: "repo", branch: "main", directory: "bucket", reserve: 100 * MiB };
const git = {
  run: (_root: string, args: ReadonlyArray<string>) =>
    Effect.succeed({
      exitCode: 0,
      stderr: "",
      stdout: args[0] === "rev-parse" ? "f".repeat(40) : String(8 * MiB),
    }),
};

it.effect(
  "serializes competing boards through checkout, rechecks space and resumes after retirement",
  () =>
    Effect.gen(function* () {
      let available = request.reserve + 264 * MiB;
      let busy = 0;
      let peak = 0;
      const start = (root: string) => {
        const check = makeWorktreeBudget(git, () => Effect.sync(() => available));
        return withWorktreeDisk(
          Effect.gen(function* () {
            const pause = yield* check({ ...request, root });
            if (pause) return pause;
            peak = Math.max(peak, ++busy);
            yield* Effect.yieldNow;
            available -= 8 * MiB;
            busy--;
            return null;
          }),
        );
      };
      const outcomes = yield* Effect.all([start("alpha"), start("beta")], {
        concurrency: "unbounded",
      });
      expect(outcomes.filter((x) => x === null)).toHaveLength(1);
      expect(outcomes.find(Boolean)).toContain("retry automatically");
      expect(peak).toBe(1);
      yield* withWorktreeDisk(Effect.fail("failed checkout")).pipe(Effect.ignore);
      yield* withWorktreeDisk(
        Effect.sync(() => {
          available += 8 * MiB;
        }),
      );
      expect(yield* start("gamma")).toBeNull();
    }),
);

it.effect("fails closed on unreadable space and detects a drop during estimation", () =>
  Effect.gen(function* () {
    const probes = [null, 500 * MiB, 360 * MiB, 500 * MiB, 500 * MiB];
    const check = makeWorktreeBudget(git, () => Effect.sync(() => probes.shift() ?? null));
    expect(yield* check(request)).toContain("cannot measure");
    expect(yield* check(request)).toContain("checkout");
    expect(yield* check(request)).toBeNull();
  }),
);

it.effect(
  "checks the existing parent of a new bucket but never crosses a dangling mount alias",
  () =>
    Effect.gen(function* () {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-budget-"));
      try {
        const bucket = NodePath.join(dir, "bucket");
        expect(yield* destinationFreeBytes(bucket)).toBeGreaterThan(0);
        NodeFS.symlinkSync(NodePath.join(dir, "missing"), bucket, "junction");
        expect(yield* destinationFreeBytes(bucket)).toBeNull();
      } finally {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    }),
);

it("keeps builders stopped until the full reserve recovers", () => {
  expect(builderDiskPause(12, 20, true)).toBeNull();
  expect(builderDiskPause(11, 20, true)).toContain("preserved");
  expect(builderDiskPause(19, 20, false)).toContain("retry automatically");
  expect(builderDiskPause(20, 20, false)).toBeNull();
  expect(builderDiskPause(null, 20, true)).toBeNull();
  expect(builderDiskPause(null, 20, false)).toContain("cannot measure");
  expect(builderDiskPause(0, 0, false)).toBeNull();
});

it.effect("preserves the default allowance but refuses an incomplete owner estimate", () =>
  Effect.gen(function* () {
    const check = makeWorktreeBudget(
      {
        run: (_cwd, args) =>
          Effect.succeed({
            exitCode: 0,
            stdout: args[0] === "rev-parse" ? "1".repeat(40) : "2",
            stdoutTruncated: args[0] === "ls-tree",
            stderr: "",
          }),
      },
      () => Effect.succeed(2048 * MiB),
    );
    expect(yield* check(request)).toBeNull();
    expect(yield* check({ ...request, strict: true })).toContain("Cannot safely estimate");
  }),
);

it.effect("counts tracked bytes above the owner reserve before admitting a checkout", () =>
  Effect.gen(function* () {
    let available = request.reserve + 264 * MiB - 1;
    const check = makeWorktreeBudget(git, () => Effect.succeed(available));
    expect(yield* check({ ...request, strict: true })).toContain("including the checkout");
    available++;
    expect(yield* check({ ...request, strict: true })).toBeNull();
  }),
);

it.effect("C2 interrupts Git during strict sizing and releases the checkout permit", () =>
  Effect.gen(function* () {
    const sizing = yield* Deferred.make<void>();
    let cancelled = false;
    const check = makeWorktreeBudget(
      {
        run: (cwd, args, options) => {
          if (args[0] !== "ls-tree") return git.run(cwd, args);
          expect(options?.timeoutMs).toBe(30000);
          expect(options?.maxOutputBytes).toBe(8 * MiB);
          return Effect.gen(function* () {
            yield* Deferred.succeed(sizing, undefined);
            return yield* Effect.never;
          }).pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                cancelled = true;
              }),
            ),
          );
        },
      },
      () => Effect.succeed(2048 * MiB),
    );
    const fiber = yield* withWorktreeDisk(check({ ...request, strict: true })).pipe(
      Effect.forkChild,
    );
    yield* Deferred.await(sizing);
    const start = performance.now();
    yield* Fiber.interrupt(fiber);
    expect(cancelled).toBe(true);
    yield* withWorktreeDisk(Effect.void);
    yield* Effect.logInfo(
      "C2 interrupted sizing and reacquired disk permit in ms",
      performance.now() - start,
    );
  }),
);

it.effect("C2 refuses 500001 entries and backs off failed automatic listings until Retry", () =>
  Effect.gen(function* () {
    let listings = 0;
    const check = makeWorktreeBudget(
      {
        run: (cwd, args) => {
          if (args[0] !== "ls-tree") return git.run(cwd, args);
          listings++;
          return Effect.succeed({
            exitCode: 0,
            stdout: listings === 1 ? "1\n".repeat(500001) : "1",
            stderr: "",
          });
        },
      },
      () => Effect.succeed(2048 * MiB),
    );
    const strict = { ...request, strict: true };
    expect(yield* check(strict)).toContain("Cannot safely estimate");
    for (let i = 0; i < 8; i++)
      expect(yield* check({ ...strict, polling: true })).toContain("Cannot safely estimate");
    expect(listings).toBe(1);
    expect(yield* check(strict)).toBeNull();
    expect(listings).toBe(2);
  }),
);
