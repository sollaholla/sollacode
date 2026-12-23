// @effect-diagnostics nodeBuiltinImport:off - Writes owner files and receipts into a temporary state directory.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, beforeEach, describe, vi } from "vite-plus/test";

import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ServerConfig } from "../../config.ts";
import { VibeStore } from "../../persistence/Services/VibeStore.ts";
import { isWindows } from "./files.ts";
import { VERIFICATION_CONFIG_FILE, commandHash, type VerificationProject } from "./config.ts";
import { openReceiptStore, saveReceipt } from "./receipts.ts";
import { startingReceipt } from "./runner.ts";
import { createRunTempDirectory } from "./sandbox.ts";
import {
  MAX_QUEUED_RUNS,
  VibeVerification,
  VibeVerificationLive,
  RUNNER_GATE_TIMEOUT_MS,
  isBroadWindowsReadRoot,
  isWindowsAppAliasStub,
  makeWith,
  resolveVerificationRunsDirectory,
  runnerGateFor,
  sameVerificationRepositoryRoot,
  windowsNpmCliCandidates,
  windowsNpmCodexCandidates,
  windowsPnpmCandidates,
} from "./VibeVerification.ts";

let stateDir: string;
let repo: string;
beforeEach(() => {
  stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "verification-service-"));
  repo = NodePath.join(stateDir, "repo");
  NodeFS.mkdirSync(repo);
});
afterEach(() => NodeFS.rmSync(stateDir, { recursive: true, force: true }));

const commit = "c".repeat(40);
const project = (): VerificationProject => ({
  repositoryRoot: repo,
  codex: { path: "/opt/example/codex", sha256: "a".repeat(64) },
  git: { path: "/opt/example/git", sha256: "b".repeat(64) },
  commands: [
    {
      id: "unit-tests",
      argv: ["/usr/bin/true"],
      timeoutSeconds: 60,
      resultFiles: [],
      required: true,
    },
    { id: "smoke", argv: ["/usr/bin/true"], timeoutSeconds: 60, resultFiles: [] },
  ],
});
const writeConfig = (value: unknown, directory = stateDir) =>
  NodeFS.writeFileSync(NodePath.join(directory, VERIFICATION_CONFIG_FILE), JSON.stringify(value));

/** A passed receipt of the project's required command at `commit`. */
const passedReceipt = (configured: VerificationProject, receiptId: string) => {
  const command = configured.commands[0]!;
  return {
    version: 1 as const,
    receiptId,
    key: "k",
    status: "passed" as const,
    repositoryRoot: repo,
    commit,
    commandId: command.id,
    commandHash: commandHash(configured, command),
    required: true,
    adapter: { codexPath: "/x", codexSha256: "s", platform: "macos", windowsMxc: false },
    selfTest: { passed: true, checks: [] },
    process: {
      exitCode: 0,
      signal: null,
      timedOut: false,
      outputLimit: false,
      survivors: false,
      durationMs: 1,
    },
    artifacts: [],
    startedAt: "2026-01-01T00:00:00.000Z",
  };
};

const service = <A, E>(effect: Effect.Effect<A, E, VibeVerification>) =>
  Effect.gen(function* () {
    const layer = VibeVerificationLive.pipe(
      Layer.provide(Layer.succeed(ServerConfig, ServerConfig.of({ stateDir } as never))),
      Layer.provide(Layer.succeed(VibeStore, VibeStore.of({} as never))),
    );
    return yield* effect.pipe(Effect.provide(layer));
  });

const gate = (input: { repositoryRoot: string | null; commit: string | null }) =>
  service(Effect.flatMap(VibeVerification, (verification) => verification.gate(input)));

describe("VibeVerification gate", () => {
  it.effect("gates that time out leave no receipt scan running, and count as unanswered", () =>
    service(
      Effect.gen(function* () {
        writeConfig({ version: 1, projects: [project()] });
        const store = openReceiptStore(stateDir);
        NodeAssert.ok(store);
        const receipts = 20;
        for (let index = 0; index < receipts; index++)
          saveReceipt(store, passedReceipt(project(), index.toString(16).padStart(32, "0")));
        const ask = runnerGateFor({ repositoryRoot: repo, commit });
        const open = NodeFS.promises.open.bind(NodeFS.promises);
        let letGo = () => {};
        const stuck = new Promise<void>((resolve) => (letGo = resolve));
        const opened = yield* Queue.unbounded<void>();
        const spy = vi.spyOn(NodeFS.promises, "open").mockImplementation(async (...input) => {
          Queue.offerUnsafe(opened, undefined);
          await stuck;
          return open(...input);
        });
        yield* Effect.gen(function* () {
          for (let attempt = 1; attempt <= 3; attempt++) {
            const asking = yield* Effect.forkChild(Effect.flip(ask));
            yield* Queue.take(opened);
            yield* TestClock.adjust(RUNNER_GATE_TIMEOUT_MS);
            const unanswered = yield* Fiber.join(asking);
            NodeAssert.equal(unanswered._tag, "RunnerGateUnanswered");
            NodeAssert.equal(spy.mock.calls.length, attempt);
          }
          letGo();
          const answered = yield* ask;
          NodeAssert.equal(answered.provenReceipts.size, receipts);
          // One read each for the abandoned scans, then a single full one.
          NodeAssert.equal(spy.mock.calls.length, 3 + receipts);
        }).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));
      }),
    ),
  );

  it.effect("adds nothing while the owner has not enabled the runner", () =>
    Effect.gen(function* () {
      const result = yield* gate({ repositoryRoot: repo, commit });
      NodeAssert.deepEqual(result.blockers, []);
      NodeAssert.equal(result.provenReceipts.size, 0);
    }),
  );

  it.effect("blocks every approval while the owner file is invalid", () =>
    Effect.gen(function* () {
      NodeFS.writeFileSync(NodePath.join(stateDir, VERIFICATION_CONFIG_FILE), "{ not json");
      const result = yield* gate({ repositoryRoot: repo, commit });
      NodeAssert.equal(result.blockers.length, 1);
      NodeAssert.match(result.blockers[0]!, /invalid/u);
      writeConfig({ version: 1, projects: [{ ...project(), unknownKey: true }] });
      NodeAssert.equal((yield* gate({ repositoryRoot: "/elsewhere", commit })).blockers.length, 1);
    }),
  );

  it.effect("names the failing setting in the blocker and the reviewer's listing", () =>
    Effect.gen(function* () {
      const broken = project();
      writeConfig({
        version: 1,
        projects: [
          {
            ...broken,
            env: { EXAMPLE_TOKEN: "do-not-print-me" },
            commands: [{ ...broken.commands[0]!, timeoutSeconds: "soon" }],
          },
        ],
      });
      const expected = "projects[0].commands[0].timeoutSeconds: expected a number";
      const blocker = (yield* gate({ repositoryRoot: repo, commit })).blockers[0] ?? "";
      NodeAssert.ok(blocker.includes(expected), blocker);
      NodeAssert.ok(!blocker.includes("do-not-print-me"));
      const layer = VibeVerificationLive.pipe(
        Layer.provide(Layer.succeed(ServerConfig, ServerConfig.of({ stateDir } as never))),
        Layer.provide(
          Layer.succeed(
            VibeStore,
            VibeStore.of({
              getReviewByThread: () =>
                Effect.succeed(
                  Option.some({
                    reviewId: "r1",
                    itemId: "i1",
                    status: "running",
                    reviewedCommit: commit,
                  }),
                ),
              getItem: () =>
                Effect.succeed(
                  Option.some({ itemId: "i1", activeReviewId: "r1", repositoryRoot: repo }),
                ),
            } as never),
          ),
        ),
      );
      const listing = yield* Effect.flatMap(VibeVerification, (verification) =>
        verification.list("thread-1" as never),
      ).pipe(Effect.provide(layer));
      NodeAssert.equal(listing.enabled, false);
      NodeAssert.equal(listing.reason, `The owner's runner configuration is invalid: ${expected}.`);
    }),
  );

  it.effect("ignores repositories the owner did not configure", () =>
    Effect.gen(function* () {
      writeConfig({ version: 1, projects: [project()] });
      const other = NodePath.join(stateDir, "other");
      NodeFS.mkdirSync(other);
      NodeAssert.deepEqual((yield* gate({ repositoryRoot: other, commit })).blockers, []);
    }),
  );

  it.effect("blocks approvals while a configured repository cannot be resolved", () =>
    Effect.gen(function* () {
      writeConfig({ version: 1, projects: [project()] });
      NodeFS.rmSync(repo, { recursive: true });
      const result = yield* gate({ repositoryRoot: repo, commit });
      NodeAssert.equal(result.blockers.length, 1);
      NodeAssert.match(result.blockers[0]!, /cannot be resolved/u);
      NodeAssert.equal(result.provenReceipts.size, 0);
    }),
  );

  it.effect.skipIf(isWindows || NodeOS.userInfo().uid === 0)(
    "blocks approvals when receipts cannot be read",
    () =>
      Effect.gen(function* () {
        writeConfig({ version: 1, projects: [project()] });
        const store = openReceiptStore(stateDir);
        NodeAssert.ok(store);
        NodeFS.chmodSync(store.receipts, 0o000);
        const result = yield* gate({ repositoryRoot: repo, commit }).pipe(
          Effect.ensuring(Effect.sync(() => NodeFS.chmodSync(store.receipts, 0o700))),
        );
        NodeAssert.equal(result.blockers.length, 1);
        NodeAssert.match(result.blockers[0]!, /could not be read/u);
      }),
  );

  it.effect("never trusts settings or receipts kept inside the reviewed repository", () =>
    Effect.gen(function* () {
      // A state folder inside the checkout: everything in it could be the repository's own files.
      const outer = repo;
      const inner = NodePath.join(outer, ".t3");
      NodeFS.mkdirSync(inner);
      const forged = { ...project(), repositoryRoot: outer };
      writeConfig({ version: 1, projects: [forged] }, inner);
      const store = openReceiptStore(inner);
      NodeAssert.ok(store);
      const command = forged.commands[0]!;
      saveReceipt(store, {
        version: 1,
        receiptId: "f".repeat(32),
        key: "k",
        status: "passed",
        repositoryRoot: outer,
        commit,
        commandId: command.id,
        commandHash: commandHash(forged, command),
        required: true,
        adapter: { codexPath: "/x", codexSha256: "s", platform: "windows", windowsMxc: true },
        selfTest: { passed: true, checks: [] },
        process: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          outputLimit: false,
          survivors: false,
          durationMs: 1,
        },
        artifacts: [],
        startedAt: "2026-01-01T00:00:00.000Z",
      });
      const result = yield* Effect.gen(function* () {
        const verification = yield* VibeVerification;
        return yield* verification.gate({ repositoryRoot: outer, commit });
      }).pipe(
        Effect.provide(
          VibeVerificationLive.pipe(
            Layer.provide(
              Layer.succeed(ServerConfig, ServerConfig.of({ stateDir: inner } as never)),
            ),
            Layer.provide(Layer.succeed(VibeStore, VibeStore.of({} as never))),
          ),
        ),
      );
      NodeAssert.equal(result.provenReceipts.size, 0);
      NodeAssert.equal(result.blockers.length, 1);
      NodeAssert.match(result.blockers[0]!, /cannot be trusted/u);
    }),
  );

  it.effect("never trusts state inside the item's own checkout at approval", () =>
    Effect.gen(function* () {
      // The repository lives elsewhere; the state folder sits in the item's worktree.
      const worktree = NodePath.join(stateDir, "worktree");
      const inner = NodePath.join(worktree, ".t3");
      NodeFS.mkdirSync(inner, { recursive: true });
      writeConfig({ version: 1, projects: [project()] }, inner);
      const result = yield* Effect.gen(function* () {
        const verification = yield* VibeVerification;
        return yield* verification.gate({ repositoryRoot: repo, worktreePath: worktree, commit });
      }).pipe(
        Effect.provide(
          VibeVerificationLive.pipe(
            Layer.provide(
              Layer.succeed(ServerConfig, ServerConfig.of({ stateDir: inner } as never)),
            ),
            Layer.provide(Layer.succeed(VibeStore, VibeStore.of({} as never))),
          ),
        ),
      );
      NodeAssert.equal(result.provenReceipts.size, 0);
      NodeAssert.match(result.blockers[0] ?? "", /cannot be trusted/u);
      // Removing the file, or leaving a dangling link, must not lift the block.
      const gateWith = () =>
        Effect.gen(function* () {
          const verification = yield* VibeVerification;
          return yield* verification.gate({ repositoryRoot: repo, worktreePath: worktree, commit });
        }).pipe(
          Effect.provide(
            VibeVerificationLive.pipe(
              Layer.provide(
                Layer.succeed(ServerConfig, ServerConfig.of({ stateDir: inner } as never)),
              ),
              Layer.provide(Layer.succeed(VibeStore, VibeStore.of({} as never))),
            ),
          ),
        );
      const file = NodePath.join(inner, VERIFICATION_CONFIG_FILE);
      NodeFS.rmSync(file);
      NodeAssert.match((yield* gateWith()).blockers[0] ?? "", /cannot be trusted/u);
      if (!isWindows) {
        NodeFS.symlinkSync(NodePath.join(inner, "missing.json"), file);
        NodeAssert.match((yield* gateWith()).blockers[0] ?? "", /cannot be trusted/u);
      }
    }),
  );

  it.effect("refuses a pinned git or Codex installed inside the repository", () =>
    Effect.gen(function* () {
      const tools = NodePath.join(repo, "tools", "git", "bin");
      NodeFS.mkdirSync(tools, { recursive: true });
      writeConfig({
        version: 1,
        projects: [
          { ...project(), git: { path: NodePath.join(tools, "git"), sha256: "b".repeat(64) } },
        ],
      });
      const result = yield* gate({ repositoryRoot: repo, commit });
      NodeAssert.equal(result.blockers.length, 1);
      NodeAssert.match(result.blockers[0]!, /installed inside this repository/u);
    }),
  );

  it.effect("holds a required command until a passed receipt for the exact commit exists", () =>
    Effect.gen(function* () {
      const configured = project();
      writeConfig({ version: 1, projects: [configured] });
      const missing = yield* gate({ repositoryRoot: repo, commit });
      NodeAssert.deepEqual(missing.blockers.length, 1);
      NodeAssert.match(missing.blockers[0]!, /unit-tests/u);
      // No exact commit: required commands cannot be proven.
      NodeAssert.equal((yield* gate({ repositoryRoot: repo, commit: null })).blockers.length, 1);

      const store = openReceiptStore(stateDir);
      NodeAssert.ok(store);
      const command = configured.commands[0]!;
      const receipt = passedReceipt(configured, "b".repeat(32));
      saveReceipt(store, { ...receipt, commit: "d".repeat(40), receiptId: "e".repeat(32) });
      NodeAssert.equal((yield* gate({ repositoryRoot: repo, commit })).blockers.length, 1);
      saveReceipt(store, receipt);
      const passed = yield* gate({ repositoryRoot: repo, commit });
      NodeAssert.deepEqual(passed.blockers, []);
      // An unbound command's receipt is proven but may be cited for no criterion.
      NodeAssert.deepEqual(
        [...passed.provenReceipts],
        [[receipt.receiptId, { commandId: "unit-tests", adHoc: false, criteria: [] }]],
      );
      // The owner binds it to criteria; the binding is read at gate time, so the
      // receipt stays valid and now proves exactly what the owner declared.
      writeConfig({
        version: 1,
        projects: [
          {
            ...configured,
            commands: [{ ...command, criteria: ["C1", "C3"] }, configured.commands[1]!],
          },
        ],
      });
      const bound = yield* gate({ repositoryRoot: repo, commit });
      NodeAssert.deepEqual(bound.blockers, []);
      NodeAssert.deepEqual(bound.provenReceipts.get(receipt.receiptId), {
        commandId: "unit-tests",
        adHoc: false,
        criteria: ["C1", "C3"],
      });
      // Changing the command definition retires its old receipts.
      writeConfig({
        version: 1,
        projects: [{ ...configured, commands: [{ ...command, timeoutSeconds: 61 }] }],
      });
      NodeAssert.equal((yield* gate({ repositoryRoot: repo, commit })).blockers.length, 1);
    }),
  );
});

describe("VibeVerification runs", () => {
  it.effect("starts one run per command and commit until that run has fully settled", () =>
    Effect.gen(function* () {
      writeConfig({ version: 1, projects: [project()] });
      const review = { reviewId: "r1", itemId: "i1", status: "running", reviewedCommit: commit };
      const item = { itemId: "i1", activeReviewId: "r1", repositoryRoot: repo };
      const started: string[] = [];
      let startedOne!: () => void;
      let finishCleanup!: () => void;
      let settled!: () => void;
      const firstStarted = new Promise<void>((resolve) => (startedOne = resolve));
      const cleanup = new Promise<void>((resolve) => (finishCleanup = resolve));
      const firstSettled = new Promise<void>((resolve) => (settled = resolve));
      const layer = Layer.effect(
        VibeVerification,
        makeWith({
          // Records a failed result at once, then holds its cleanup open.
          runner: async (request) => {
            started.push(request.receiptId!);
            const failed = {
              ...startingReceipt(request),
              status: "failed" as const,
              finishedAt: "2026-01-01T00:00:01.000Z",
            };
            saveReceipt(request.store, failed);
            startedOne();
            if (started.length === 1) await cleanup;
            return failed;
          },
          onSettled: () => settled(),
        }),
      ).pipe(
        Layer.provide(Layer.succeed(ServerConfig, ServerConfig.of({ stateDir } as never))),
        Layer.provide(
          Layer.succeed(
            VibeStore,
            VibeStore.of({
              getReviewByThread: () => Effect.succeed(Option.some(review)),
              getItem: () => Effect.succeed(Option.some(item)),
              getBoard: () => Effect.succeed(Option.none()),
            } as never),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const verification = yield* VibeVerification;
        const run = () => verification.run("thread-1" as never, "smoke");
        const first = yield* run();
        NodeAssert.equal(first.reused, false);
        yield* Effect.promise(() => firstStarted);
        // Finished but still cleaning up: every request, concurrent or not, gets the same run.
        const again = yield* Effect.all([run(), run(), run()], { concurrency: "unbounded" });
        for (const result of again) {
          NodeAssert.equal(result.reused, true);
          NodeAssert.equal(result.receipt.receiptId, first.receipt.receiptId);
        }
        NodeAssert.deepEqual(started, [first.receipt.receiptId]);
        finishCleanup();
        yield* Effect.promise(() => firstSettled);
        const next = yield* run();
        NodeAssert.equal(next.reused, false);
        NodeAssert.notEqual(next.receipt.receiptId, first.receipt.receiptId);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("waits for a run when asked, and answers at once when nothing here is running it", () =>
    Effect.gen(function* () {
      writeConfig({ version: 1, projects: [project()] });
      const review = { reviewId: "r1", itemId: "i1", status: "running", reviewedCommit: commit };
      const item = { itemId: "i1", activeReviewId: "r1", repositoryRoot: repo };
      let finish!: () => void;
      let runs = 0;
      const layer = Layer.effect(
        VibeVerification,
        makeWith({
          runner: async (request) => {
            runs++;
            await new Promise<void>((resolve) => (finish = resolve));
            const passed = {
              ...startingReceipt(request),
              status: "passed" as const,
              finishedAt: "2026-01-01T00:00:01.000Z",
            };
            saveReceipt(request.store, passed);
            return passed;
          },
        }),
      ).pipe(
        Layer.provide(Layer.succeed(ServerConfig, ServerConfig.of({ stateDir } as never))),
        Layer.provide(
          Layer.succeed(
            VibeStore,
            VibeStore.of({
              getReviewByThread: () => Effect.succeed(Option.some(review)),
              getItem: () => Effect.succeed(Option.some(item)),
              getBoard: () => Effect.succeed(Option.none()),
            } as never),
          ),
        ),
      );
      // The test clock stands still unless moved, so a wait can only end with its run.
      yield* Effect.gen(function* () {
        const verification = yield* VibeVerification;
        const thread = "thread-1" as never;
        const { receiptId, status } = (yield* verification.run(thread, "smoke")).receipt;
        NodeAssert.equal(status, "running");
        const peek = Effect.map(verification.get(thread, receiptId), (it) => it.receipt.status);

        // A call that gives up part-way leaves the run and the other waiters alone.
        const stopped = yield* Effect.forkChild(verification.get(thread, receiptId, 240));
        NodeAssert.equal(yield* peek, "running");
        yield* Fiber.interrupt(stopped);

        // A wait that runs out reports the run as still going.
        const short = yield* Effect.forkChild(verification.get(thread, receiptId, 30));
        const ranOut = yield* Effect.raceFirst(
          Fiber.join(short),
          Effect.forever(Effect.andThen(TestClock.adjust("30 seconds"), peek)),
        );
        NodeAssert.equal(ranOut.receipt.status, "running");

        const [waited, joined] = yield* Effect.all(
          [
            verification.get(thread, receiptId, 240),
            verification.run(thread, "smoke", 240),
            Effect.andThen(
              peek,
              Effect.sync(() => finish()),
            ),
          ],
          { concurrency: "unbounded" },
        );
        NodeAssert.equal(waited.receipt.status, "passed");
        NodeAssert.equal(joined.receipt.status, "passed");
        NodeAssert.equal(joined.receipt.receiptId, receiptId);
        NodeAssert.equal(runs, 1);

        // Left "running" by a server that died: nothing here can finish it, so do not wait.
        const store = openReceiptStore(stateDir);
        NodeAssert.ok(store);
        const orphan = "f".repeat(32);
        saveReceipt(store, { ...passedReceipt(project(), orphan), status: "running" });
        const left = yield* verification.get(thread, orphan, 240);
        NodeAssert.equal(left.receipt.status, "running");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("runs in the project's own worktree folder, and nowhere else while it is missing", () =>
    Effect.gen(function* () {
      writeConfig({ version: 1, projects: [project()] });
      const folder = NodePath.join(stateDir, "..", `${NodePath.basename(stateDir)}-trees`);
      const review = { reviewId: "r1", itemId: "i1", status: "running", reviewedCommit: commit };
      const item = { itemId: "i1", projectId: "p1", activeReviewId: "r1", repositoryRoot: repo };
      const directories: string[] = [];
      const reserves: Array<number | undefined> = [];
      let settled!: () => void;
      const finished = new Promise<void>((resolve) => (settled = resolve));
      const layer = Layer.effect(
        VibeVerification,
        makeWith({
          runner: async (request) => {
            directories.push(request.runsDirectory);
            reserves.push(request.reserveBytes);
            const failed = { ...startingReceipt(request), status: "failed" as const };
            saveReceipt(request.store, failed);
            return failed;
          },
          onSettled: () => settled(),
        }),
      ).pipe(
        Layer.provide(Layer.succeed(ServerConfig, ServerConfig.of({ stateDir } as never))),
        Layer.provide(
          Layer.succeed(
            VibeStore,
            VibeStore.of({
              getReviewByThread: () => Effect.succeed(Option.some(review)),
              getItem: () => Effect.succeed(Option.some(item)),
              getBoard: () =>
                Effect.succeed(
                  Option.some({ worktreesDir: folder, worktreeReserveBytes: 40 * 1024 ** 3 }),
                ),
            } as never),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const verification = yield* VibeVerification;
        const refused = yield* verification.run("thread-1" as never, "smoke").pipe(Effect.flip);
        NodeAssert.match(refused.detail, /is missing/u);
        NodeAssert.equal(NodeFS.existsSync(folder), false);
        NodeFS.mkdirSync(folder);
        yield* verification.run("thread-1" as never, "smoke");
        yield* Effect.promise(() => finished);
        NodeAssert.equal(directories.length, 1);
        NodeAssert.deepEqual(reserves, [40 * 1024 ** 3]);
        NodeAssert.equal(NodePath.dirname(directories[0]!), NodePath.resolve(folder));
        NodeAssert.match(NodePath.basename(directories[0]!), /^vr-[0-9a-f]{6}$/u);
      }).pipe(
        Effect.provide(layer),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true }))),
      );
    }),
  );

  it.effect("never queues more runs than the limit, even when requests arrive together", () =>
    Effect.gen(function* () {
      const commands = Array.from({ length: MAX_QUEUED_RUNS + 1 }, (_, index) => ({
        id: `smoke-${index}`,
        argv: ["/usr/bin/true"],
        timeoutSeconds: 60,
        resultFiles: [],
      }));
      writeConfig({ version: 1, projects: [{ ...project(), commands }] });
      const review = { reviewId: "r1", itemId: "i1", status: "running", reviewedCommit: commit };
      const item = { itemId: "i1", activeReviewId: "r1", repositoryRoot: repo };
      let finish!: () => void;
      const held = new Promise<void>((resolve) => (finish = resolve));
      const layer = Layer.effect(
        VibeVerification,
        makeWith({
          runner: async (request) => {
            await held;
            return startingReceipt(request);
          },
        }),
      ).pipe(
        Layer.provide(Layer.succeed(ServerConfig, ServerConfig.of({ stateDir } as never))),
        Layer.provide(
          Layer.succeed(
            VibeStore,
            VibeStore.of({
              getReviewByThread: () => Effect.succeed(Option.some(review)),
              getItem: () => Effect.succeed(Option.some(item)),
              getBoard: () => Effect.succeed(Option.none()),
            } as never),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const verification = yield* VibeVerification;
        const results = yield* Effect.all(
          commands.map((command) =>
            Effect.result(verification.run("thread-1" as never, command.id)),
          ),
          { concurrency: "unbounded" },
        );
        NodeAssert.equal(
          results.filter((result) => result._tag === "Success").length,
          MAX_QUEUED_RUNS,
        );
        finish();
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "runs ad-hoc reviewer checks without vibe-verification.json or codex when the worker has full-access, uses host-worktree mode, and satisfies gate()",
    () =>
      Effect.gen(function* () {
        const review = {
          reviewId: "r-adhoc",
          itemId: "i-adhoc",
          status: "running",
          reviewedCommit: commit,
        };
        const item = {
          itemId: "i-adhoc",
          activeReviewId: "r-adhoc",
          repositoryRoot: repo,
          workerThreadId: "vibe-item:i-adhoc:builder",
        };
        let runtimeMode: "full-access" | "approval-required" = "full-access";
        let capturedMode: string | undefined;
        const layer = Layer.effect(
          VibeVerification,
          makeWith({
            runner: async (request) => {
              capturedMode = request.executionMode;
              const finished = {
                ...startingReceipt(request),
                status: "passed" as const,
                selfTest: { passed: true, checks: [] },
                process: {
                  exitCode: 0,
                  signal: null,
                  timedOut: false,
                  outputLimit: false,
                  survivors: false,
                  durationMs: 12,
                },
                stdoutTail: "ok 1 passed",
                finishedAt: request.now(),
              };
              saveReceipt(request.store, finished);
              return finished;
            },
          }),
        ).pipe(
          Layer.provide(Layer.succeed(ServerConfig, ServerConfig.of({ stateDir } as never))),
          Layer.provide(
            Layer.succeed(
              VibeStore,
              VibeStore.of({
                getReviewByThread: () => Effect.succeed(Option.some(review)),
                getItem: () => Effect.succeed(Option.some(item)),
                getBoard: () => Effect.succeed(Option.none()),
              } as never),
            ),
          ),
          Layer.provide(
            Layer.succeed(
              ProjectionSnapshotQuery,
              ProjectionSnapshotQuery.of({
                getThreadShellById: () => Effect.succeed(Option.some({ runtimeMode } as never)),
              } as never),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const verification = yield* VibeVerification;
          const listed = yield* verification.list("vibe-review:i-adhoc" as never);
          NodeAssert.equal(listed.enabled, true);
          NodeAssert.equal(listed.adHocSupported, true);
          NodeAssert.match(listed.hint ?? "", /criteria=\['C1', …\]/u);

          // Shells are still banned in ad-hoc mode.
          const shellErr = yield* Effect.flip(
            verification.runAdHoc("vibe-review:i-adhoc" as never, {
              argv: ["/bin/sh", "-c", "true"],
              criteria: ["C1"],
            }),
          );
          NodeAssert.match(shellErr.detail, /shell/iu);

          // Approved direct command runs in host-worktree mode, waits for settlement, and proves the commit in gate().
          // A run must say which criteria it proves, as valid criterion IDs.
          for (const criteria of [[], ["lint"], ["C0"]]) {
            const unbound = yield* Effect.flip(
              verification.runAdHoc("vibe-review:i-adhoc" as never, {
                argv: [process.execPath, "--version"],
                criteria,
              }),
            );
            NodeAssert.match(unbound.detail, /criteria must list the criterion IDs/u);
          }

          const outcome = yield* verification.runAdHoc("vibe-review:i-adhoc" as never, {
            argv: [process.execPath, "--version"],
            criteria: ["C1", "C1"],
            waitSeconds: 5,
          });
          NodeAssert.equal(capturedMode, "host-worktree");
          NodeAssert.equal(outcome.reused, false);
          NodeAssert.equal(outcome.receipt.status, "passed");
          NodeAssert.equal(outcome.receipt.provesCommit, true);
          NodeAssert.equal(outcome.receipt.stdoutTail, "ok 1 passed");
          NodeAssert.deepEqual(outcome.receipt.criteria, ["C1"]);

          // The same receipt is reused for the same criteria, but never handed out for
          // other criteria: those get a run of their own, bound to them.
          const again = yield* verification.runAdHoc("vibe-review:i-adhoc" as never, {
            argv: [process.execPath, "--version"],
            criteria: ["C1"],
            waitSeconds: 5,
          });
          NodeAssert.equal(again.reused, true);
          NodeAssert.equal(again.receipt.receiptId, outcome.receipt.receiptId);
          const other = yield* verification.runAdHoc("vibe-review:i-adhoc" as never, {
            argv: [process.execPath, "--version"],
            criteria: ["C2"],
            waitSeconds: 5,
          });
          NodeAssert.equal(other.reused, false);
          NodeAssert.notEqual(other.receipt.receiptId, outcome.receipt.receiptId);

          const gateResult = yield* verification.gate({ repositoryRoot: repo, commit });
          NodeAssert.equal(gateResult.available, true);
          NodeAssert.deepEqual(gateResult.provenReceipts.get(outcome.receipt.receiptId), {
            commandId: outcome.receipt.commandId,
            adHoc: true,
            criteria: ["C1"],
          });
          NodeAssert.deepEqual(gateResult.provenReceipts.get(other.receipt.receiptId)?.criteria, [
            "C2",
          ]);
          const listed2 = yield* verification.list("vibe-review:i-adhoc" as never);
          NodeAssert.deepEqual(
            listed2.adHocReceipts?.map((receipt) => receipt.criteria).toSorted(),
            [["C1"], ["C2"]],
          );

          // Without full-access, ad-hoc execution is refused.
          runtimeMode = "approval-required";
          const denied = yield* Effect.flip(
            verification.runAdHoc("vibe-review:i-adhoc" as never, {
              argv: [process.execPath, "--version"],
              criteria: ["C1"],
            }),
          );
          NodeAssert.match(denied.detail, /Full access/iu);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "sweeps stale run temp folders for its stateDir at startup without touching other servers",
    () =>
      Effect.gen(function* () {
        const baseDir = NodePath.join(stateDir, "home", ".solla-code");
        const realisticStateDir = NodePath.join(baseDir, "userdata");
        const otherStateDir = NodePath.join(stateDir, "other-userdata");
        NodeFS.mkdirSync(realisticStateDir, { recursive: true, mode: 0o700 });
        NodeFS.mkdirSync(otherStateDir, { recursive: true, mode: 0o700 });

        const ownRunsDir = NodePath.join(realisticStateDir, "vibe-verification", "runs");
        const otherRunsDir = NodePath.join(otherStateDir, "vibe-verification", "runs");
        // Ensure parent dirs exist before creating run temp dirs so scope hashes match startup.
        NodeAssert.ok(openReceiptStore(realisticStateDir));
        NodeAssert.ok(openReceiptStore(otherStateDir));

        const staleOwnTmp = createRunTempDirectory(ownRunsDir, {
          stateDir: realisticStateDir,
          baseDir,
        });
        const activeOtherTmp = createRunTempDirectory(otherRunsDir, {
          stateDir: otherStateDir,
        });
        NodeAssert.ok(staleOwnTmp, "expected stale own run temp dir");
        NodeAssert.ok(activeOtherTmp, "expected active other run temp dir");
        try {
          NodeAssert.equal(NodeFS.existsSync(staleOwnTmp), true);
          NodeAssert.equal(NodeFS.existsSync(activeOtherTmp), true);

          const layer = VibeVerificationLive.pipe(
            Layer.provide(
              Layer.succeed(
                ServerConfig,
                ServerConfig.of({ stateDir: realisticStateDir, baseDir } as never),
              ),
            ),
            Layer.provide(Layer.succeed(VibeStore, VibeStore.of({} as never))),
          );
          yield* Effect.flatMap(VibeVerification, (verification) =>
            verification.gate({ repositoryRoot: repo, commit }),
          ).pipe(Effect.provide(layer));

          NodeAssert.equal(NodeFS.existsSync(staleOwnTmp), false);
          NodeAssert.equal(NodeFS.existsSync(activeOtherTmp), true);
        } finally {
          NodeFS.rmSync(staleOwnTmp, { recursive: true, force: true });
          NodeFS.rmSync(activeOtherTmp, { recursive: true, force: true });
        }
      }),
  );

  it("discovers native Windows Codex/pnpm locations, filters WindowsApps stubs, and avoids broad Windows read roots", () => {
    NodeAssert.equal(
      isWindowsAppAliasStub("C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe"),
      true,
    );
    NodeAssert.equal(isWindowsAppAliasStub("C:\\Python312\\python.exe"), false);

    const codexCandidates = windowsNpmCodexCandidates(
      {
        APPDATA: "C:\\Users\\me\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local",
      },
      "C:\\Users\\me",
    );
    NodeAssert.equal(
      codexCandidates.some((entry) =>
        entry.endsWith(
          "\\@openai\\codex\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe",
        ),
      ),
      true,
    );
    NodeAssert.equal(
      codexCandidates.some((entry) =>
        entry.endsWith(
          "\\@openai\\codex\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\codex\\codex.exe",
        ),
      ),
      true,
    );

    const pnpmCandidates = windowsPnpmCandidates(
      "C:\\Program Files\\nodejs\\node.exe",
      {
        APPDATA: "C:\\Users\\me\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local",
      },
      "C:\\Users\\me",
    );
    NodeAssert.equal(
      pnpmCandidates.includes("C:\\Users\\me\\AppData\\Local\\pnpm\\pnpm.exe"),
      true,
    );
    NodeAssert.equal(
      pnpmCandidates.includes(
        "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\pnpm\\bin\\pnpm.cjs",
      ),
      true,
    );

    NodeAssert.equal(
      windowsNpmCliCandidates("C:\\Program Files\\nodejs\\node.exe", "npm").includes(
        "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js",
      ),
      true,
    );
    NodeAssert.equal(
      windowsNpmCliCandidates("C:\\Program Files\\nodejs\\node.exe", "npx").includes(
        "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js",
      ),
      true,
    );

    NodeAssert.equal(isBroadWindowsReadRoot("C:\\Program Files", "C:\\Users\\me"), true);
    NodeAssert.equal(isBroadWindowsReadRoot("C:\\ProgramData", "C:\\Users\\me"), true);
    NodeAssert.equal(
      isBroadWindowsReadRoot("C:\\Users\\me\\AppData\\Roaming", "C:\\Users\\me"),
      true,
    );
    NodeAssert.equal(isBroadWindowsReadRoot("C:\\Program Files\\nodejs", "C:\\Users\\me"), false);
    NodeAssert.equal(isBroadWindowsReadRoot("C:\\ProgramData\\miniconda3", "C:\\Users\\me"), false);

    NodeAssert.equal(
      resolveVerificationRunsDirectory(
        "C:\\Users\\me\\.solla-code\\userdata",
        "C:\\Users\\me\\.solla-code",
        true,
      ),
      "C:\\Users\\me\\.solla-code\\vr",
    );
    NodeAssert.equal(
      resolveVerificationRunsDirectory("C:\\Users\\me\\.solla-code\\userdata", undefined, true),
      "C:\\Users\\me\\.solla-code\\userdata\\vibe-verification\\runs",
    );
    NodeAssert.equal(
      resolveVerificationRunsDirectory(
        "/Users/me/.solla-code/userdata",
        "/Users/me/.solla-code",
        false,
      ),
      "/Users/me/.solla-code/userdata/vibe-verification/runs",
    );

    NodeAssert.equal(sameVerificationRepositoryRoot("D:/Acme", "D:\\Acme", true), true);
    NodeAssert.equal(sameVerificationRepositoryRoot("d:/acme/", "D:\\Acme", true), true);
    NodeAssert.equal(sameVerificationRepositoryRoot("D:/Acme", "D:\\Other", true), false);
    NodeAssert.equal(
      sameVerificationRepositoryRoot("/Users/me/Acme/", "/Users/me/Acme", false),
      true,
    );
  });
});
