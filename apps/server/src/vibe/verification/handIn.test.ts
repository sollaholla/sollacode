// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off - Checks throwaway Git repositories.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { it } from "@effect/vitest";
import { ProjectId, ThreadId, VibeItemId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, beforeEach, describe } from "vite-plus/test";

import { ServerConfig } from "../../config.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VibeStore } from "../../persistence/Services/VibeStore.ts";
import { HostMemoryProbe } from "../hostMemory.ts";
import type { VibeGitRunner } from "../vibeGit.ts";
import type { HandInItem } from "./handInRunner.ts";
import { runGit } from "./integration.test-fixture.ts";
import { type VerificationReceipt, saveReceipt, storeArtifact } from "./receipts.ts";
import { startingReceipt } from "./runner.ts";
import { type VerificationOptions, VibeVerification, makeWith } from "./VibeVerification.ts";

let root: string;
let repo: string;
let worktree: string;
let stateDir: string;

const write = (base: string, path: string, text: string) => {
  const target = NodePath.join(base, path);
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.writeFileSync(target, text);
};
const commitAll = (cwd: string, message: string) => {
  runGit(cwd, "add", "-A");
  runGit(cwd, "commit", "-q", "-m", message);
  return runGit(cwd, "rev-parse", "HEAD");
};

/**
 * A type checker small enough to read: every `BAD <text>` line is an error,
 * printed the way tsc prints it. It follows `// uses <file>` into another
 * package, as a real checker follows an import.
 */
const CHECKER = `
import fs from "node:fs";
let bad = 0;
const seen = new Set();
const check = (file) => {
  if (seen.has(file)) return;
  seen.add(file);
  fs.readFileSync(file, "utf8").split("\\n").forEach((line, index) => {
    if (line.startsWith("// uses ")) check(line.slice(8).trim());
    if (!line.startsWith("BAD ")) return;
    bad = 1;
    console.log(file + "(" + (index + 1) + ",1): error TS2322: " + line.slice(4));
  });
};
for (const name of fs.readdirSync("src")) check("src/" + name);
process.exit(bad);
`;

beforeEach(() => {
  root = NodeFS.realpathSync.native(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-hand-in-")),
  );
  repo = NodePath.join(root, "repo");
  worktree = NodePath.join(root, "worktree");
  stateDir = NodePath.join(root, "state");
  NodeFS.mkdirSync(repo);
  NodeFS.mkdirSync(stateDir, { mode: 0o700 });
  runGit(repo, "init", "-q", "-b", "main");
  write(repo, ".gitignore", "node_modules\n");
  write(repo, "check.mjs", CHECKER);
  write(repo, "pnpm-lock.yaml", "lockfileVersion: 1\n");
  write(repo, "notes/readme.md", "Notes\n");
  for (const name of ["shared", "app"])
    write(
      repo,
      `packages/${name}/package.json`,
      `{ "scripts": { "typecheck": "node ../../check.mjs" } }\n`,
    );
  write(repo, "packages/shared/src/lib.ts", "export {};\n");
  write(repo, "packages/app/src/main.ts", "// uses ../shared/src/lib.ts\nBAD Old mistake.\n");
  commitAll(repo, "base");
  // Installed dependencies, which are never committed.
  NodeFS.mkdirSync(NodePath.join(repo, "node_modules"));
  runGit(repo, "worktree", "add", "-q", "-b", "vibe/example", worktree, "main");
});
afterEach(() => NodeFS.rmSync(root, { recursive: true, force: true }));

const git: Pick<VibeGitRunner, "run"> = {
  run: (cwd, args, options) =>
    Effect.sync(() => {
      const result = NodeChildProcess.spawnSync("git", args, {
        cwd,
        encoding: "utf8",
        ...(options?.stdin === undefined ? {} : { input: options.stdin }),
      });
      return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
    }),
};

const handIn = (commit: string, itemId = "item-1"): HandInItem => ({
  itemId: VibeItemId.make(itemId),
  projectId: ProjectId.make("project-acme"),
  workerThreadId: ThreadId.make(`vibe-item:${itemId}:builder`),
  repositoryRoot: repo,
  worktreePath: worktree,
  baseBranch: "main",
  commit,
});

type Outcome = Partial<VerificationReceipt> & { readonly stdout?: string };

/** Stands in for the runner: records each run and leaves the receipt `answer` describes. */
const fakeRunner = (
  answer: (run: { commit: string; packages: ReadonlyArray<string> }) => Outcome | Promise<Outcome>,
) => {
  const runs: Array<{ commit: string; packages: ReadonlyArray<string> }> = [];
  const runner: NonNullable<VerificationOptions["runner"]> = async (request) => {
    const listed = JSON.parse(request.command.argv.at(-1)!) as ReadonlyArray<ReadonlyArray<string>>;
    const run = { commit: request.commit, packages: listed.map(([folder]) => folder!) };
    runs.push(run);
    const { stdout = "", ...outcome } = await answer(run);
    const starting = startingReceipt(request);
    const receipt: VerificationReceipt = {
      ...starting,
      selfTest: { passed: true, checks: [] },
      status: "failed",
      reason: "exited with 1",
      process: {
        exitCode: 1,
        signal: null,
        timedOut: false,
        outputLimit: false,
        survivors: false,
        durationMs: 5,
      },
      artifacts: [
        storeArtifact(request.store, starting.receiptId, "stdout.txt", Buffer.from(stdout)),
      ],
      finishedAt: request.now(),
      ...outcome,
    };
    saveReceipt(request.store, receipt);
    return receipt;
  };
  return { runner, runs };
};
const passed = {
  status: "passed",
  reason: "",
  process: {
    exitCode: 0,
    signal: null,
    timedOut: false,
    outputLimit: false,
    survivors: false,
    durationMs: 5,
  },
} satisfies Outcome;
const listing = (folder: string, ...lines: ReadonlyArray<string>) =>
  [`@@root ${root}`, `@@package ${folder}`, ...lines, "@@exit 1", ""].join("\n");

const verification = (
  options: VerificationOptions,
  records: { readonly review?: object; readonly item?: object } = {},
) =>
  Layer.effect(VibeVerification, makeWith({ git, ...options })).pipe(
    Layer.provide(Layer.succeed(ServerConfig, ServerConfig.of({ stateDir } as never))),
    Layer.provide(
      Layer.succeed(
        VibeStore,
        VibeStore.of({
          getBoard: () => Effect.succeed(Option.none()),
          getReviewByThread: () => Effect.succeed(Option.fromNullishOr(records.review)),
          getItem: () => Effect.succeed(Option.fromNullishOr(records.item)),
          listProjectWorktreeFolders: () => Effect.succeed([]),
        } as never),
      ),
    ),
  );

const typecheck = (item: HandInItem, waitSeconds = 240) =>
  Effect.flatMap(VibeVerification, (service) => service.typecheckHandIn(item, waitSeconds));

describe("Solla's typecheck at hand-in", () => {
  it.effect("returns a new error with its file, line and message", () => {
    write(worktree, "packages/shared/src/lib.ts", "export {};\nBAD New mistake.\n");
    const commit = commitAll(worktree, "change");
    const fake = fakeRunner((run) =>
      run.commit === commit
        ? { stdout: listing("packages/shared", "src/lib.ts(2,1): error TS2322: New mistake.") }
        : passed,
    );
    return Effect.gen(function* () {
      const result = yield* typecheck(handIn(commit));
      NodeAssert.equal(result.status, "new-errors");
      NodeAssert.deepEqual(result.status === "new-errors" && result.errors, [
        {
          file: "packages/shared/src/lib.ts",
          line: 2,
          column: 1,
          severity: "error",
          code: "TS2322",
          message: "New mistake.",
        },
      ]);
      // Only the package the change touched, on the commit handed in and then on its base.
      NodeAssert.deepEqual(fake.runs, [
        { commit, packages: ["packages/shared"] },
        { commit: runGit(repo, "rev-parse", "main"), packages: ["packages/shared"] },
      ]);
    }).pipe(Effect.provide(verification(fake)));
  });

  it.effect("does not blame the item for an error the base branch has", () => {
    write(
      worktree,
      "packages/app/src/main.ts",
      "// uses ../shared/src/lib.ts\n\nBAD Old mistake.\n",
    );
    const commit = commitAll(worktree, "change");
    const fake = fakeRunner((run) => ({
      stdout: listing(
        "packages/app",
        `src/main.ts(${run.commit === commit ? 3 : 2},1): error TS2322: Old mistake.`,
      ),
    }));
    return Effect.gen(function* () {
      const result = yield* typecheck(handIn(commit));
      NodeAssert.equal(result.status, "clear");
      NodeAssert.equal(result.status === "clear" && result.existing, 1);
    }).pipe(Effect.provide(verification(fake)));
  });

  it.effect("compares with the commit the item branched from, not the branch since", () => {
    const branched = runGit(repo, "rev-parse", "main");
    write(worktree, "packages/app/src/main.ts", "BAD Old mistake.\n");
    const commit = commitAll(worktree, "change");
    write(repo, "packages/app/src/main.ts", "export {};\n");
    commitAll(repo, "fixed on main meanwhile");
    const fake = fakeRunner(() => ({
      stdout: listing("packages/app", "src/main.ts(1,1): error TS2322: Old mistake."),
    }));
    return Effect.gen(function* () {
      NodeAssert.equal((yield* typecheck(handIn(commit))).status, "clear");
      NodeAssert.equal(fake.runs[1]?.commit, branched);
    }).pipe(Effect.provide(verification(fake)));
  });

  it.effect("runs nothing without a typecheck script or a typed file", () => {
    const fake = fakeRunner(() => passed);
    write(worktree, "notes/readme.md", "More notes\n");
    const notes = commitAll(worktree, "notes");
    write(worktree, "tools/run.ts", "export {};\n");
    const tools = commitAll(worktree, "a file outside every package");
    return Effect.gen(function* () {
      NodeAssert.deepEqual(yield* typecheck(handIn(notes)), { status: "skipped" });
      NodeAssert.deepEqual(yield* typecheck(handIn(tools)), { status: "skipped" });
      NodeAssert.deepEqual(fake.runs, []);
    }).pipe(Effect.provide(verification(fake)));
  });

  it.effect("lets the hand-in through, and says why, when the check cannot finish", () => {
    write(worktree, "packages/shared/src/lib.ts", "export const a = 1;\n");
    const commit = commitAll(worktree, "change");
    // The last one ended by itself, so its receipt would answer a later run too.
    const cases: ReadonlyArray<readonly [Outcome, RegExp]> = [
      [{ status: "unsupported", reason: "not enough disk space" }, /disk space/u],
      [
        { reason: "timed out", process: { ...passed.process, exitCode: null, timedOut: true } },
        /^timed out$/u,
      ],
      [{ stdout: listing("packages/shared", "sh: tsc: not found") }, /without listing errors/u],
    ];
    return Effect.forEach(cases, ([outcome, reason]) =>
      Effect.gen(function* () {
        const result = yield* typecheck(handIn(commit));
        NodeAssert.equal(result.status, "not-run");
        NodeAssert.match(result.status === "not-run" ? result.reason : "", reason);
      }).pipe(Effect.provide(verification(fakeRunner(() => outcome)))),
    );
  });

  it.effect("runs nothing on a board without Full access, as for a Reviewer's own runs", () => {
    write(worktree, "packages/shared/src/lib.ts", "BAD New mistake.\n");
    const commit = commitAll(worktree, "change");
    const fake = fakeRunner(() => passed);
    const shells = Layer.mock(ProjectionSnapshotQuery)({
      getThreadShellById: () =>
        Effect.succeed(Option.some({ runtimeMode: "approval-required" } as never)),
    });
    return Effect.gen(function* () {
      const result = yield* typecheck(handIn(commit));
      NodeAssert.equal(result.status, "not-run");
      NodeAssert.match(result.status === "not-run" ? result.reason : "", /Full access/u);
      NodeAssert.deepEqual(fake.runs, []);
    }).pipe(Effect.provide(verification(fake).pipe(Layer.provide(shells))));
  });

  it.effect("does not guess when the base branch cannot be checked", () => {
    write(worktree, "packages/shared/src/lib.ts", "BAD New mistake.\n");
    const commit = commitAll(worktree, "change");
    const fake = fakeRunner((run) =>
      run.commit === commit
        ? { stdout: listing("packages/shared", "src/lib.ts(1,1): error TS2322: New mistake.") }
        : { reason: "timed out", process: { ...passed.process, timedOut: true } },
    );
    return Effect.gen(function* () {
      const result = yield* typecheck(handIn(commit));
      NodeAssert.equal(result.status, "not-run");
      NodeAssert.match(
        result.status === "not-run" ? result.reason : "",
        /compared with the base branch \(timed out\)/u,
      );
    }).pipe(Effect.provide(verification(fake)));
  });

  it.effect("says when dependencies are missing or belong to another lockfile", () => {
    write(worktree, "packages/shared/src/lib.ts", "export const a = 1;\n");
    write(worktree, "pnpm-lock.yaml", "lockfileVersion: 2\n");
    const commit = commitAll(worktree, "change dependencies");
    const fake = fakeRunner(() => passed);
    return Effect.gen(function* () {
      const result = yield* typecheck(handIn(commit));
      NodeAssert.match(result.status === "not-run" ? result.reason : "", /not installed/u);
      NodeAssert.deepEqual(fake.runs, []);
      // Installed in the item's own worktree, they are the right ones.
      NodeFS.mkdirSync(NodePath.join(worktree, "node_modules"));
      NodeAssert.equal((yield* typecheck(handIn(commit))).status, "clear");
    }).pipe(Effect.provide(verification(fake)));
  });

  it.effect("checks one commit once, passed or failed, across items and restarts", () => {
    write(worktree, "packages/shared/src/lib.ts", "export const a = 1;\n");
    const good = commitAll(worktree, "good");
    write(worktree, "packages/shared/src/lib.ts", "BAD New mistake.\n");
    const bad = commitAll(worktree, "bad");
    const fake = fakeRunner((run) =>
      run.commit === bad
        ? { stdout: listing("packages/shared", "src/lib.ts(1,1): error TS2322: New mistake.") }
        : passed,
    );
    const both = Effect.gen(function* () {
      const results = [
        yield* typecheck(handIn(good)),
        yield* typecheck(handIn(good)),
        yield* typecheck(handIn(bad)),
        yield* typecheck(handIn(bad, "item-2")),
      ];
      NodeAssert.deepEqual(
        results.map((result) => result.status),
        ["clear", "clear", "new-errors", "new-errors"],
      );
    });
    return Effect.gen(function* () {
      yield* both.pipe(Effect.provide(verification(fake)));
      const runs = fake.runs.length;
      NodeAssert.equal(runs, 3);
      yield* both.pipe(Effect.provide(verification(fake)));
      NodeAssert.equal(fake.runs.length, runs);
    });
  });

  it.effect("keeps checking after a caller stops waiting, and answers the next one", () => {
    write(worktree, "packages/shared/src/lib.ts", "export const a = 1;\n");
    const commit = commitAll(worktree, "change");
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    const fake = fakeRunner(async () => {
      await held;
      return passed;
    });
    return Effect.gen(function* () {
      const service = yield* VibeVerification;
      const item = handIn(commit);
      const running = { status: "running", packages: ["packages/shared"] };
      NodeAssert.deepEqual(yield* typecheck(item, 0), running);
      const waiting = yield* Effect.forkChild(typecheck(item, 30));
      yield* TestClock.adjust("30 seconds");
      NodeAssert.deepEqual(yield* Fiber.join(waiting), running);
      NodeAssert.deepEqual(yield* service.latestTypecheck(item.itemId), {
        commit,
        result: running,
      });
      finish();
      NodeAssert.equal((yield* typecheck(item)).status, "clear");
      NodeAssert.equal(fake.runs.length, 1);
    }).pipe(Effect.provide(verification(fake)));
  });

  it.effect("holds memory only while it runs, and goes ahead unchecked when there is none", () => {
    write(worktree, "packages/shared/src/lib.ts", "export const a = 1;\n");
    const commit = commitAll(worktree, "change");
    const events: string[] = [];
    const fake = fakeRunner(() => {
      events.push("run");
      return passed;
    });
    const reserveMemory = (threadId: ThreadId) =>
      Effect.sync(() => {
        events.push(`reserve ${threadId}`);
        return { ok: true as const, release: Effect.sync(() => void events.push("release")) };
      });
    const reasonWith = (options: VerificationOptions, freePercent: number) =>
      typecheck(handIn(commit)).pipe(
        Effect.provide(verification({ ...fake, ...options })),
        Effect.provideService(HostMemoryProbe, Effect.succeed({ freePercent, lowPercent: 25 })),
        Effect.map((result) => (result.status === "not-run" ? result.reason : result.status)),
      );
    return Effect.gen(function* () {
      const reserved = "other work has reserved this computer's memory";
      NodeAssert.equal(
        yield* reasonWith(
          { reserveMemory: () => Effect.succeed({ ok: false, reason: reserved }) },
          80,
        ),
        reserved,
      );
      NodeAssert.match(yield* reasonWith({ reserveMemory }, 10), /low on memory/u);
      NodeAssert.deepEqual(events, []);
      NodeAssert.equal(yield* reasonWith({ reserveMemory }, 80), "clear");
      NodeAssert.deepEqual(events, ["reserve vibe-item:item-1:builder", "run", "release"]);
    });
  });
});

describe("citing the hand-in typecheck in a review", () => {
  const reviewer = ThreadId.make("vibe-review:item-1");

  it.effect("binds a passed check of the reviewed commit to criteria, without a second run", () => {
    write(worktree, "packages/shared/src/lib.ts", "export const a = 1;\n");
    const commit = commitAll(worktree, "change");
    const review = { reviewId: "r1", itemId: "item-1", status: "running", reviewedCommit: commit };
    const item = { ...handIn(commit), activeReviewId: "r1" };
    const fake = fakeRunner(() => ({ ...passed, stdout: "@@exit 0\n" }));
    return Effect.gen(function* () {
      const service = yield* VibeVerification;
      const result = yield* typecheck(handIn(commit));
      NodeAssert.ok(result.status === "clear");
      const gate = service.gate({ repositoryRoot: repo, worktreePath: worktree, commit });
      // Until a Reviewer binds it, Solla's own check proves no criterion.
      NodeAssert.deepEqual((yield* gate).provenReceipts.get(result.receiptId)?.criteria, []);

      const cited = yield* service.citeHandIn(reviewer, result.receiptId, ["C3", "C1", "C3"]);
      NodeAssert.notEqual(cited.receiptId, result.receiptId);
      NodeAssert.equal(cited.provesCommit, true);
      NodeAssert.deepEqual((yield* gate).provenReceipts.get(cited.receiptId)?.criteria, [
        "C1",
        "C3",
      ]);
      const again = yield* service.citeHandIn(reviewer, result.receiptId, ["C1", "C3"]);
      NodeAssert.equal(again.receiptId, cited.receiptId);
      const other = yield* service.citeHandIn(reviewer, result.receiptId, ["C2"]);
      NodeAssert.notEqual(other.receiptId, cited.receiptId);
      NodeAssert.equal(fake.runs.length, 1);

      // A copy is an ordinary receipt: its criteria are fixed.
      const recite = yield* Effect.flip(service.citeHandIn(reviewer, cited.receiptId, ["C2"]));
      NodeAssert.match(recite.detail, /Only Solla's typecheck/u);
      for (const criteria of [[], ["lint"]])
        NodeAssert.match(
          (yield* Effect.flip(service.citeHandIn(reviewer, result.receiptId, criteria))).detail,
          /criterion IDs/u,
        );
    }).pipe(Effect.provide(verification(fake, { review, item })));
  });

  it.effect("refuses a failed check, another commit's check and a closed review", () => {
    write(worktree, "packages/app/src/main.ts", "BAD Old mistake.\n");
    const failing = commitAll(worktree, "only the old error");
    write(worktree, "packages/app/src/main.ts", "export {};\n");
    const earlier = commitAll(worktree, "passes");
    write(worktree, "packages/app/src/main.ts", "export const a = 1;\n");
    const reviewed = commitAll(worktree, "under review");
    const review = { reviewId: "r1", itemId: "item-1", status: "running", reviewedCommit: failing };
    const item = { ...handIn(reviewed), activeReviewId: "r1" };
    const fake = fakeRunner((run) =>
      run.commit === earlier
        ? passed
        : { stdout: listing("packages/app", "src/main.ts(1,1): error TS2322: Old mistake.") },
    );
    return Effect.gen(function* () {
      const service = yield* VibeVerification;
      const cite = (receiptId: string) =>
        Effect.map(Effect.flip(service.citeHandIn(reviewer, receiptId, ["C1"])), (e) => e.detail);
      const old = yield* typecheck(handIn(failing));
      NodeAssert.ok(old.status === "clear" && old.existing === 1);
      NodeAssert.match(yield* cite(old.receiptId), /did not pass at the commit under review/u);
      const other = yield* typecheck(handIn(earlier));
      NodeAssert.ok(other.status === "clear");
      review.reviewedCommit = reviewed;
      NodeAssert.match(yield* cite(other.receiptId), /did not pass at the commit under review/u);
      review.status = "passed";
      NodeAssert.match(yield* cite(other.receiptId), /Only the open review/u);
    }).pipe(Effect.provide(verification(fake, { review, item })));
  });
});

it.effect(
  "runs the project's own script in the real runner, on the exact commits",
  () => {
    write(worktree, "packages/shared/src/lib.ts", "export {};\nBAD New mistake.\n");
    write(
      worktree,
      "packages/app/src/main.ts",
      "// uses ../shared/src/lib.ts\n\nBAD Old mistake.\n",
    );
    const commit = commitAll(worktree, "change");
    // Never part of the commit, so never part of the check.
    write(worktree, "packages/shared/src/scratch.ts", "BAD Uncommitted.\n");
    return Effect.gen(function* () {
      const result = yield* typecheck(handIn(commit));
      NodeAssert.equal(result.status, "new-errors", JSON.stringify(result));
      NodeAssert.ok(result.status === "new-errors");
      NodeAssert.deepEqual(result.packages, ["packages/app", "packages/shared"]);
      // The dependent package reports the same error again, under the same path.
      NodeAssert.deepEqual(
        result.errors.map((entry) => `${entry.file}:${entry.line} ${entry.message}`),
        ["packages/shared/src/lib.ts:2 New mistake."],
      );
      NodeAssert.equal(result.existing, 1);
    }).pipe(Effect.provide(verification({})), TestClock.withLive);
  },
  120_000,
);
