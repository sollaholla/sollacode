// @effect-diagnostics nodeBuiltinImport:off globalDate:off preferSchemaOverJson:off - Runs VibeVerification end to end against a throwaway Git repository.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { ServerConfig } from "../../config.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VibeStore } from "../../persistence/Services/VibeStore.ts";
import {
  clearSpacePromises,
  driveOf,
  listSpacePromises,
  openSpaceClaim,
} from "../spacePromises.ts";
import type { VibeGitRunner } from "../vibeGit.ts";
import {
  clearCheckoutSizes,
  isLowDiskErrorText,
  makeCheckoutMeasure,
  makeWorktreeBudget,
} from "../vibeStorage.ts";
import { minWorktreeFreeDiskBytes } from "../vibeStoragePolicy.ts";
import { VERIFICATION_CONFIG_FILE, type VerificationProject } from "./config.ts";
import { sha256Hex } from "./files.ts";
import {
  assertSandboxPassedOrDiagnose,
  expectedSandboxContainment,
  nodeReadRoots,
  resolveGitBinary,
  runGit,
} from "./integration.test-fixture.ts";
import { VibeVerification, VibeVerificationLive, makeWith } from "./VibeVerification.ts";

const codex = process.env.T3_TEST_CODEX_BINARY;

it.effect(
  "runs a reviewer check with no settings file under Full access and proves the exact commit",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.homedir(), ".solla-vibe-verify-test-"));
      const prevSecret = process.env.T3CODE_TEST_VERIFY_SECRET;
      process.env.T3CODE_TEST_VERIFY_SECRET = "must-not-leak-to-reviewer-check";
      try {
        const repo = NodePath.join(root, "repo");
        const builderWt = NodePath.join(root, "builder-wt");
        const baseDir = NodePath.join(root, ".solla-code");
        const stateDir = NodePath.join(baseDir, "userdata");
        NodeFS.mkdirSync(repo, { recursive: true });
        NodeFS.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

        runGit(repo, "init", "-q", "-b", "main");
        NodeFS.writeFileSync(NodePath.join(repo, "value.txt"), "base\n");
        runGit(repo, "add", "-A");
        runGit(repo, "commit", "-q", "-m", "base");
        const baseCommit = runGit(repo, "rev-parse", "HEAD");

        runGit(repo, "worktree", "add", "-q", "-b", "vibe/demo-item", builderWt, "main");
        NodeFS.writeFileSync(NodePath.join(builderWt, "value.txt"), "reviewed-commit\n");
        NodeFS.writeFileSync(
          NodePath.join(builderWt, "verify.mjs"),
          [
            'import fs from "node:fs";',
            'if (fs.readFileSync("value.txt", "utf8").trim() !== "reviewed-commit") process.exit(2);',
            'if (fs.existsSync("uncommitted.txt")) process.exit(3);',
            "if (process.env.T3CODE_TEST_VERIFY_SECRET) process.exit(4);",
            'console.log("verified-exact-commit");',
          ].join("\n"),
        );
        runGit(builderWt, "add", "-A");
        runGit(builderWt, "commit", "-q", "-m", "reviewed change");
        const reviewedCommit = runGit(builderWt, "rev-parse", "HEAD");
        // Dirty Builder worktree file must not be visible when verifying the exact reviewed commit.
        NodeFS.writeFileSync(NodePath.join(builderWt, "uncommitted.txt"), "dirty\n");

        // Deliberately no vibe-verification.json in stateDir.
        NodeAssert.equal(
          NodeFS.existsSync(NodePath.join(stateDir, VERIFICATION_CONFIG_FILE)),
          false,
        );

        const review = {
          reviewId: "r-int-adhoc",
          itemId: "i-int-adhoc",
          status: "running",
          reviewedCommit,
        };
        const item = {
          itemId: "i-int-adhoc",
          activeReviewId: "r-int-adhoc",
          repositoryRoot: repo,
          worktreePath: builderWt,
          workerThreadId: "vibe-item:i-int-adhoc:builder",
        };
        let runtimeMode: "full-access" | "approval-required" = "full-access";
        const layer = VibeVerificationLive.pipe(
          Layer.provide(
            Layer.succeed(ServerConfig, ServerConfig.of({ stateDir, baseDir } as never)),
          ),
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
          const listed = yield* verification.list("vibe-review:i-int-adhoc" as never);
          NodeAssert.equal(listed.enabled, true);
          NodeAssert.equal(listed.adHocSupported, true);
          NodeAssert.equal(listed.commit, reviewedCommit);

          const outcome = yield* verification.runAdHoc("vibe-review:i-int-adhoc" as never, {
            argv: [NodeFS.realpathSync.native(process.execPath), "verify.mjs"],
            criteria: ["C1"],
            waitSeconds: 60,
          });
          NodeAssert.equal(outcome.reused, false);
          NodeAssert.equal(outcome.receipt.status, "passed", outcome.receipt.reason);
          NodeAssert.equal(outcome.receipt.provesCommit, true);
          NodeAssert.match(outcome.receipt.stdoutTail ?? "", /verified-exact-commit/u);

          const detail = yield* verification.get(
            "vibe-review:i-int-adhoc" as never,
            outcome.receipt.receiptId,
          );
          NodeAssert.equal(detail.provesCommit, true);
          NodeAssert.equal(detail.receipt.commit, reviewedCommit);
          NodeAssert.equal(detail.receipt.status, "passed");

          const gateReviewed = yield* verification.gate({
            repositoryRoot: repo,
            worktreePath: builderWt,
            commit: reviewedCommit,
          });
          NodeAssert.equal(gateReviewed.available, true);
          NodeAssert.deepEqual(gateReviewed.blockers, []);
          NodeAssert.equal(gateReviewed.provenReceipts.has(outcome.receipt.receiptId), true);
          NodeAssert.deepEqual(
            gateReviewed.provenReceipts.get(outcome.receipt.receiptId)?.criteria,
            ["C1"],
          );

          const gateBase = yield* verification.gate({
            repositoryRoot: repo,
            worktreePath: builderWt,
            commit: baseCommit,
          });
          NodeAssert.equal(gateBase.provenReceipts.has(outcome.receipt.receiptId), false);

          runtimeMode = "approval-required";
          const denied = yield* Effect.flip(
            verification.runAdHoc("vibe-review:i-int-adhoc" as never, {
              argv: [NodeFS.realpathSync.native(process.execPath), "verify.mjs"],
              criteria: ["C1"],
            }),
          );
          NodeAssert.match(denied.detail, /Full access/iu);
        }).pipe(Effect.provide(layer));
      } finally {
        if (prevSecret === undefined) delete process.env.T3CODE_TEST_VERIFY_SECRET;
        else process.env.T3CODE_TEST_VERIFY_SECRET = prevSecret;
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
  120_000,
);

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

/** Connects to the port it is given and goes on once the test hangs up. Also works as a Git filter. */
const WAIT_SCRIPT = [
  'import net from "node:net";',
  'const socket = net.connect(Number(process.argv[2]), "127.0.0.1");',
  'socket.on("error", () => process.exit(1));',
  'socket.on("close", () => process.stdin.pipe(process.stdout));',
  "socket.resume();",
].join("\n");

/** Tells the test that `WAIT_SCRIPT` got there, and keeps it waiting until `open`. */
const makeGate = Effect.acquireRelease(
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const waiting = new Set<NodeNet.Socket>();
    const server = NodeNet.createServer((socket) => {
      waiting.add(socket);
      socket.on("error", () => undefined);
      Deferred.doneUnsafe(reached, Effect.void);
    });
    yield* Effect.callback<void>((resume) => {
      server.listen(0, "127.0.0.1", () => resume(Effect.void));
    });
    const open = Effect.sync(() => {
      for (const socket of waiting) socket.destroy();
      waiting.clear();
    });
    const { port } = server.address() as NodeNet.AddressInfo;
    return { port, reached: Deferred.await(reached), open, server };
  }),
  ({ open, server }) =>
    Effect.andThen(
      open,
      Effect.sync(() => server.close()),
    ),
);

/** A repository whose checkout takes 8 MiB on disk, of which Git's own sizes show almost nothing. */
const withRoomCheck = <A, E>(
  body: (world: {
    readonly repo: string;
    readonly git: Pick<VibeGitRunner, "run">;
    readonly listings: () => number;
    readonly reclaims: () => number;
    readonly set: (next: { free?: number; reserve?: number | null; reclaimed?: number }) => void;
    /** Makes every checkout of the repository wait in the middle for a gate's port. */
    readonly holdCheckouts: (port: number) => void;
    readonly check: (
      name: string,
      script?: string,
    ) => Effect.Effect<{ readonly status: string; readonly reason?: string | undefined }>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.suspend(() => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.homedir(), ".solla-vibe-room-test-"));
    return Effect.gen(function* () {
      const target = NodePath.join(root, "target");
      const repo = NodePath.join(root, "repo");
      const baseDir = NodePath.join(root, ".solla-code");
      const stateDir = NodePath.join(baseDir, "userdata");
      NodeFS.mkdirSync(target);
      // The board knows the repository by a link; the runner works on its real path.
      NodeFS.symlinkSync(target, repo, "junction");
      NodeFS.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      runGit(target, "init", "-q", "-b", "main");
      NodeFS.writeFileSync(NodePath.join(target, "model.bin"), "pointer\n");
      NodeFS.writeFileSync(NodePath.join(target, "ok.mjs"), "process.exit(0);\n");
      NodeFS.writeFileSync(NodePath.join(target, "wait.mjs"), WAIT_SCRIPT);
      NodeFS.writeFileSync(NodePath.join(target, ".gitattributes"), "model.bin filter=hold\n");
      runGit(target, "add", "-A");
      runGit(target, "commit", "-q", "-m", "base");
      NodeFS.writeFileSync(NodePath.join(target, "model.bin"), Buffer.alloc(8 * MiB));

      let listings = 0;
      let reclaims = 0;
      let state = {
        free: 0,
        reserve: null as number | null,
        reclaimed: undefined as number | undefined,
      };
      const git: Pick<VibeGitRunner, "run"> = {
        run: (cwd, args) =>
          Effect.sync(() => {
            if (args[0] === "ls-files") listings += 1;
            return { exitCode: 0, stdout: runGit(cwd, ...args), stderr: "" };
          }),
      };
      const review = {
        reviewId: "r-room",
        itemId: "i-room",
        status: "running",
        reviewedCommit: runGit(target, "rev-parse", "HEAD"),
      };
      const item = {
        itemId: "i-room",
        projectId: "p-room",
        activeReviewId: "r-room",
        repositoryRoot: repo,
      };
      const layer = Layer.effect(
        VibeVerification,
        makeWith({
          git,
          readFreeBytes: () => Effect.sync(() => state.free),
          onLowDisk: async () => {
            reclaims += 1;
            if (state.reclaimed !== undefined) state.free = state.reclaimed;
          },
        }),
      ).pipe(
        Layer.provide(Layer.succeed(ServerConfig, ServerConfig.of({ stateDir, baseDir } as never))),
        Layer.provide(
          Layer.succeed(
            VibeStore,
            VibeStore.of({
              getReviewByThread: () => Effect.succeed(Option.some(review)),
              getItem: () => Effect.succeed(Option.some(item)),
              getBoard: () =>
                Effect.sync(() => Option.some({ worktreeReserveBytes: state.reserve })),
            } as never),
          ),
        ),
      );
      // Nothing is measured or promised yet, as right after Solla starts.
      clearCheckoutSizes();
      clearSpacePromises();
      yield* Effect.gen(function* () {
        const verification = yield* VibeVerification;
        yield* body({
          repo,
          git,
          listings: () => listings,
          reclaims: () => reclaims,
          set: (next) => {
            state = { ...state, reclaimed: undefined, ...next };
          },
          holdCheckouts: (port) => {
            const quoted = [process.execPath, NodePath.join(target, "wait.mjs")].map(
              (part) => `"${part.replaceAll("\\", "/")}"`,
            );
            runGit(target, "config", "filter.hold.smudge", `${quoted.join(" ")} ${port}`);
          },
          check: (name, script = "ok.mjs") =>
            verification
              .runAdHoc("vibe-review:i-room" as never, {
                argv: [NodeFS.realpathSync.native(process.execPath), script, name],
                criteria: ["C1"],
                waitSeconds: 60,
              })
              .pipe(
                Effect.map(({ receipt }) => receipt),
                Effect.orDie,
              ),
        });
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          clearCheckoutSizes();
          NodeFS.rmSync(root, { recursive: true, force: true });
        }),
      ),
    );
  });

it.effect(
  "measures an unknown checkout before a run, and refuses one that does not fit with the numbers",
  () =>
    withRoomCheck(({ listings, reclaims, set, check }) =>
      Effect.gen(function* () {
        // Room for the reserve and Git's buffer, but for half of the files only.
        const withoutCheckout = minWorktreeFreeDiskBytes() + GiB / 4;
        set({ free: withoutCheckout + 4 * MiB });
        const refused = yield* check("first");
        NodeAssert.equal(refused.status, "unsupported");
        NodeAssert.match(refused.reason ?? "", /it needs 5\.26 GB free and 5\.25 GB is free/u);
        NodeAssert.equal(listings(), 1);
        NodeAssert.equal(reclaims(), 1);

        // The same run goes ahead once cleaning up made room for all of them.
        set({ free: withoutCheckout + 4 * MiB, reclaimed: withoutCheckout + 9 * MiB });
        const passed = yield* check("first");
        NodeAssert.equal(passed.status, "passed", passed.reason);
        NodeAssert.equal(reclaims(), 2);
        NodeAssert.equal(listings(), 1);
      }),
    ),
  120_000,
);

it.effect(
  "reuses the size the board measured through a link to the repository",
  () =>
    withRoomCheck(({ repo, git, listings, set, check }) =>
      Effect.gen(function* () {
        const measured = yield* makeCheckoutMeasure(git)(repo);
        NodeAssert.ok(measured.ready && (measured.bytes ?? 0) > 8 * MiB);
        set({ free: minWorktreeFreeDiskBytes() + GiB / 4 + 4 * MiB });
        NodeAssert.equal((yield* check("linked")).status, "unsupported");
        NodeAssert.equal(listings(), 1);
      }),
    ),
  120_000,
);

it.effect(
  "keeps the board's own reserve free",
  () =>
    withRoomCheck(({ set, check }) =>
      Effect.gen(function* () {
        set({ free: 30 * GiB, reserve: 40 * GiB });
        const refused = yield* check("reserve");
        NodeAssert.equal(refused.status, "unsupported");
        NodeAssert.match(refused.reason ?? "", /it needs 40\.3 GB free and 30\.0 GB is free/u);
        set({ reserve: null });
        const passed = yield* check("reserve");
        NodeAssert.equal(passed.status, "passed", passed.reason);
      }),
    ),
  120_000,
);

/** Room for one 8 MiB checkout beside the reserve and Git's buffer, but not for two. */
const ROOM_FOR_ONE = minWorktreeFreeDiskBytes() + GiB / 4 + 12 * MiB;

it.effect(
  "keeps a run's room while its checkout is written, so a new worktree waits for the rest",
  () =>
    withRoomCheck(({ repo, git, set, holdCheckouts, check }) =>
      Effect.gen(function* () {
        const gate = yield* makeGate;
        holdCheckouts(gate.port);
        set({ free: ROOM_FOR_ONE });
        const worktree = makeWorktreeBudget(git, () => Effect.succeed(ROOM_FOR_ONE))({
          root: repo,
          directory: NodePath.dirname(repo),
          branch: "main",
          reserve: minWorktreeFreeDiskBytes(),
        });
        NodeAssert.equal(yield* worktree, null);

        const run = yield* Effect.forkChild(check("held"));
        yield* gate.reached;
        // Git is in the middle of the run's checkout, and the drive still shows the same room.
        const pause = yield* worktree;
        yield* gate.open;
        const receipt = yield* Fiber.join(run);
        NodeAssert.equal(receipt.status, "passed", receipt.reason);
        NodeAssert.equal(pause?.kind, "space");
        NodeAssert.match(pause?.message ?? "", /another checkout/u);

        NodeAssert.equal(yield* worktree, null);
      }).pipe(Effect.scoped),
    ),
  120_000,
);

/** What all checkouts together were promised on the drive holding `path`. */
const promisedAt = (path: string) =>
  Effect.promise(async () => listSpacePromises(await driveOf(path))());

it.effect(
  "refuses a run while a new worktree is being written, and says so",
  () =>
    withRoomCheck(({ repo, git, reclaims, set, check }) =>
      Effect.gen(function* () {
        set({ free: ROOM_FOR_ONE });
        const claim = openSpaceClaim();
        const pause = yield* makeWorktreeBudget(git, () => Effect.succeed(ROOM_FOR_ONE))({
          root: repo,
          directory: NodePath.dirname(repo),
          branch: "main",
          reserve: minWorktreeFreeDiskBytes(),
          claim,
        });
        NodeAssert.equal(pause, null);

        const refused = yield* check("refused");
        NodeAssert.equal(refused.status, "unsupported");
        NodeAssert.match(
          refused.reason ?? "",
          /it needs 5\.26 GB free and 5\.26 GB is free, but another checkout that is still being created needs 264 MB of it/u,
        );
        NodeAssert.equal(isLowDiskErrorText(refused.reason), true);
        NodeAssert.equal(reclaims(), 1);

        claim.release();
        const passed = yield* check("refused");
        NodeAssert.equal(passed.status, "passed", passed.reason);
        NodeAssert.equal(yield* promisedAt(repo), 0);
      }),
    ),
  120_000,
);

it.effect(
  "gives a run's room back once its checkout is written or has failed, not when the run ends",
  () =>
    withRoomCheck(({ repo, set, holdCheckouts, check }) =>
      Effect.gen(function* () {
        const gate = yield* makeGate;
        set({ free: ROOM_FOR_ONE });
        const run = yield* Effect.forkChild(check(String(gate.port), "wait.mjs"));
        yield* gate.reached;
        // The command is running now, for as long as it likes.
        NodeAssert.equal(yield* promisedAt(repo), 0);
        yield* gate.open;
        const receipt = yield* Fiber.join(run);
        NodeAssert.equal(receipt.status, "passed", receipt.reason);

        // Nothing listens on this port, so the filter fails and Git gives up.
        holdCheckouts(1);
        runGit(repo, "config", "filter.hold.required", "true");
        const failed = yield* check("broken");
        NodeAssert.equal(failed.status, "failed");
        NodeAssert.match(failed.reason ?? "", /could not create verification worktree/u);
        NodeAssert.equal(yield* promisedAt(repo), 0);
      }).pipe(Effect.scoped),
    ),
  120_000,
);

it.effect(
  "gives a run's room back when Solla stops it in the middle of its checkout",
  () =>
    Effect.gen(function* () {
      const gate = yield* makeGate;
      yield* withRoomCheck(({ repo, set, holdCheckouts, check }) =>
        Effect.gen(function* () {
          holdCheckouts(gate.port);
          set({ free: ROOM_FOR_ONE });
          yield* Effect.forkChild(check("stopped"));
          yield* gate.reached;
          NodeAssert.ok((yield* promisedAt(repo)) > 256 * MiB);
        }),
      );
      // The gate is still closed: only the stop can have ended the run.
      NodeAssert.equal(yield* promisedAt(NodeOS.homedir()), 0);
    }).pipe(Effect.scoped),
  120_000,
);

it.effect.skipIf(!codex)(
  "runs an owner-configured real-sandbox check via VibeVerification and proves the exact commit",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.homedir(), ".solla-vibe-sandbox-test-"));
      try {
        const repo = NodePath.join(root, "repo");
        const baseDir = NodePath.join(root, ".solla-code");
        const stateDir = NodePath.join(baseDir, "userdata");
        NodeFS.mkdirSync(repo, { recursive: true });
        NodeFS.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

        runGit(repo, "init", "-q", "-b", "main");
        NodeFS.writeFileSync(NodePath.join(repo, "marker.txt"), "exact-commit-value\n");
        NodeFS.writeFileSync(
          NodePath.join(repo, "check.mjs"),
          [
            'import fs from "node:fs";',
            'const text = fs.readFileSync("marker.txt", "utf8").trim();',
            'if (text !== "exact-commit-value") process.exit(2);',
            'fs.writeFileSync(process.argv[2], "proved:" + text + "\\n");',
          ].join("\n"),
        );
        runGit(repo, "add", "-A");
        runGit(repo, "commit", "-q", "-m", "exact commit");
        const reviewedCommit = runGit(repo, "rev-parse", "HEAD");

        const binary = NodeFS.realpathSync.native(codex!);
        const gitPath = resolveGitBinary(repo);
        const nodeBinary = NodeFS.realpathSync.native(process.execPath);
        const project: VerificationProject = {
          repositoryRoot: repo,
          codex: { path: binary, sha256: sha256Hex(NodeFS.readFileSync(binary)) },
          git: { path: gitPath, sha256: sha256Hex(NodeFS.readFileSync(gitPath)) },
          readRoots: nodeReadRoots(nodeBinary, root),
          limits: { diskReserveBytes: 1, memoryReserveBytes: 0 },
          commands: [
            {
              id: "verify-commit",
              argv: [nodeBinary, "check.mjs", "{output}/proof.txt"],
              timeoutSeconds: 60,
              resultFiles: ["proof.txt"],
              captureStdout: true,
              required: true,
            },
          ],
        };
        NodeFS.writeFileSync(
          NodePath.join(stateDir, VERIFICATION_CONFIG_FILE),
          JSON.stringify({ version: 1, projects: [project] }, null, 2),
        );

        const review = {
          reviewId: "r-int-sandbox",
          itemId: "i-int-sandbox",
          status: "running",
          reviewedCommit,
        };
        const item = {
          itemId: "i-int-sandbox",
          activeReviewId: "r-int-sandbox",
          repositoryRoot: repo,
        };
        let resolveSettled!: () => void;
        const settled = new Promise<void>((resolve) => {
          resolveSettled = resolve;
        });
        const layer = Layer.effect(
          VibeVerification,
          makeWith({ onSettled: () => resolveSettled() }),
        ).pipe(
          Layer.provide(
            Layer.succeed(ServerConfig, ServerConfig.of({ stateDir, baseDir } as never)),
          ),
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
          const beforeGate = yield* verification.gate({
            repositoryRoot: repo,
            commit: reviewedCommit,
          });
          NodeAssert.equal(beforeGate.available, true);
          NodeAssert.equal(beforeGate.blockers.length, 1);

          const started = yield* verification.run(
            "vibe-review:i-int-sandbox" as never,
            "verify-commit",
          );
          NodeAssert.equal(started.reused, false);
          yield* Effect.promise(() => settled);

          const detail = yield* verification.get(
            "vibe-review:i-int-sandbox" as never,
            started.receipt.receiptId,
          );
          assertSandboxPassedOrDiagnose(detail.receipt, binary, root);
          NodeAssert.equal(detail.provesCommit, true);
          NodeAssert.equal(detail.receipt.adapter.containment, expectedSandboxContainment());
          NodeAssert.equal(
            detail.artifacts.find((entry) => entry.name === "proof.txt")?.text?.trim(),
            "proved:exact-commit-value",
          );

          const afterGate = yield* verification.gate({
            repositoryRoot: repo,
            commit: reviewedCommit,
          });
          NodeAssert.deepEqual(afterGate.blockers, []);
          NodeAssert.equal(afterGate.provenReceipts.has(started.receipt.receiptId), true);
        }).pipe(Effect.provide(layer));
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
  120_000,
);
